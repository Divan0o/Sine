// Offline replay through the production Workspace, storage and packaged RPC.
// The only subprocesses are the loopback service and disposable local peers.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
import * as NodeAssert from "node:assert/strict";
import * as NodeTimersPromises from "node:timers/promises";
import { bundleNative } from "./macos/Packaging/bundle-native.mjs";
import { providerFixtures } from "./verify-providers.mjs";

const assert = NodeAssert.strict;
const app = process.argv[2];
if (app && (!NodePath.isAbsolute(app) || !app.endsWith("/Sine.app"))) {
  throw new Error("Expected a candidate Sine.app");
}
const baseURL = app
  ? NodeURL.pathToFileURL(NodePath.join(app, "Contents/Resources/divano/") + "/")
  : new URL("./", import.meta.url);
const load = (relative) => import(new URL(relative, baseURL));
const { root, start, session, live, stopChild } = await load("start.mjs");
const { Workspace } = await load("macos/native/workspace.mjs");
const { DesktopStore } = await load("macos/native/store.mjs");
const { handle } = await load("macos/native/actions.mjs");
const { importRoom, exportRoom } = await load("../packages/client-runtime/src/divano/transfer.ts");
const port = 42973;
if (await live(port)) throw new Error("Isolation port busy");
const home = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "sine-native-")),
);
process.env.HOME = home;
process.env.CFFIXED_USER_HOME = home;
const uuid = () => crypto.randomUUID();
const directId = uuid();
const groupId = uuid();
const pendingId = uuid();
const oldProfile = {
  id: uuid(),
  name: "旧接口",
  model: "offline",
  base: "http://127.0.0.1:1",
  protocol: "chat",
  levels: [],
};
const author = {
  id: uuid(),
  name: "值班",
  member: "api",
  model: oldProfile.id + "/offline",
  duty: "",
  face: "tide",
  wave: "triangle",
};
const peer = { ...author, id: uuid(), name: "复核", face: "iris", wave: "square" };
const question = "旧会话正文";
const answer = "已保存的离线回复";
const importedDraft = "尚未发送的迁移草稿";
const nativeDraft = "原生对话内的草稿";
const blankDraft = "原生未选助手的草稿";
const forbidden = "只属于私有记忆的内容";

// The same old database is opened twice. Include archived group data, legacy
// attachments, a pending delivery and both kinds of unsent native drafts.
function seed(environmentId) {
  const packet = (agent) => ({
    to: "api",
    from: "me",
    agentId: agent.id,
    messageId: uuid(),
    threadId: uuid(),
    state: "sent",
    body: question,
    apiReply: answer + " · " + agent.name,
  });
  const first = { ...packet(author), chatModel: author.model };
  const old = {
    id: directId,
    revision: uuid(),
    goal: "往期核对",
    environmentId,
    projectId: uuid(),
    workspace: home,
    projectName: "离线测试",
    scratch: false,
    created: 1700000000000,
    archived: false,
    direct: true,
    agents: [author],
    entries: [
      { id: uuid(), time: 1700000001000, text: question, kind: "follow", packets: [first] },
    ],
  };
  const group = {
    ...old,
    id: groupId,
    direct: undefined,
    revision: uuid(),
    goal: "团队方案",
    archived: true,
    agents: [author, peer],
    entries: [
      {
        id: uuid(),
        time: 1700000002000,
        text: "保留团队记录",
        kind: "plan",
        packets: [packet(author), packet(peer)],
      },
    ],
  };
  const pending = {
    ...old,
    id: pendingId,
    revision: uuid(),
    goal: "在途交付",
    entries: [
      {
        id: uuid(),
        time: 1700000003000,
        text: "等待核对",
        kind: "follow",
        packets: [
          { ...packet(author), chatModel: author.model, state: "pending", apiReply: undefined },
        ],
      },
    ],
  };
  const ref = environmentId + ":" + first.threadId;
  const input = new Map([
    ...[old, group, pending].map((room) => ["divano:rooms:v4:" + room.id, JSON.stringify(room)]),
    ["divano:assistants:v2", JSON.stringify([author, peer])],
    [
      "t3code:composer-drafts:v1",
      JSON.stringify({
        state: {
          draftsByThreadKey: {
            [ref]: { prompt: importedDraft, attachments: [{ name: "附件.txt" }] },
          },
        },
      }),
    ],
  ]);
  const db = new DesktopStore(home, environmentId, () => input);
  try {
    const [draft] = db.list("oldDraft:");
    assert.equal(draft.room, directId);
    assert.equal(db.room(directId).legacyDraft, true);
    assert.equal(db.get("assistants")[0].wave, author.wave);
    assert.equal(db.get("migration").drafts, 1);
    assert.equal(db.get("migration").rooms, 3);
    assert.equal(db.get("draft:" + directId), null);
    db.set("draft:" + directId, { text: nativeDraft, assistant: author.id });
    db.set("draft:", { text: blankDraft });
    db.set("selected", directId);
    db.set("private-note", { text: forbidden });
    const file = exportRoom(db.room(directId), true);
    assert(!file.includes(forbidden) && !file.includes(importedDraft));
    assert(importRoom(file, environmentId, [], true).room.imported);
    assert.throws(() => importRoom(file, environmentId, [old], true));
    const forged = JSON.parse(file);
    forged.room.entries[0].packets[0].agentId = peer.id;
    assert.throws(() => importRoom(JSON.stringify(forged), environmentId, [], true));
    return { draftId: "oldDraft:" + draft.id, rows: savedRows(db) };
  } finally {
    db.close();
  }
}

function savedRows(db) {
  return {
    records: db.db.prepare("SELECT key,data FROM native ORDER BY key").all(),
    originals: db.db.prepare("SELECT key,data,checksum FROM originals ORDER BY key").all(),
  };
}
let service, desk, state, inbox;
const events = [];
function emit(event, data) {
  if (event === "state") state = data;
  else if (event === "botInbox") inbox = data;
  else events.push({ event, data });
}
function take(event) {
  const index = events.findIndex((item) => item.event === event);
  assert(index >= 0, "expected " + event);
  return events.splice(index, 1)[0].data;
}
async function waitFor(fn, label) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (fn()) return;
    await NodeTimersPromises.setTimeout(50);
  }
  throw Error("Timed out during " + label);
}
const act = (action) => handle(desk, action);
async function bot(method, fields, denied = false) {
  const requestId = uuid();
  await act({ op: "bot", method, requestId, ...fields });
  const result = take("botResult");
  assert.equal(result.requestId, requestId);
  if (denied) assert(result.issue, method);
  else assert.equal(result.issue, undefined, method);
  return result;
}
async function open(rpc, summary) {
  state = undefined;
  inbox = undefined;
  desk = new Workspace({
    home,
    rpc,
    summary,
    emit,
    lost: () => assert.fail("unexpected disconnect"),
    read: () => assert.fail("must not reimport an existing store"),
  });
  await desk.open({ waitForHello: true });
  assert.equal(state, undefined);
  assert.equal(inbox, undefined);
  await act({ op: "hello", profiles: [oldProfile], archive: { enabled: false } });
  await waitFor(() => state?.ready && inbox?.bots, "hello");
  assert.deepEqual(state.rooms, []);
  assert.deepEqual(state.rows, []);
  assert.equal(state.draft, "");
  assert(!state.models.some((m) => ["api", "gemini"].includes(m.member)));
  for (const marker of [
    oldProfile.id,
    question,
    answer,
    importedDraft,
    nativeDraft,
    blankDraft,
    forbidden,
  ])
    assert(!JSON.stringify(state).includes(marker));
}
async function history({ draftId, rows }) {
  await act({ op: "history.list" });
  const index = take("historyIndex");
  assert.equal(index.more, false);
  const expected = new Map([
    ["room:" + directId, answer],
    ["room:" + groupId, "保留团队记录"],
    ["room:" + pendingId, "等待核对"],
    [draftId, importedDraft],
    ["draft:" + directId, nativeDraft],
    ["draft:", blankDraft],
  ]);
  assert.deepEqual(index.items.map((item) => item.id).sort(), [...expected.keys()].sort());
  assert(index.items.find((item) => item.id === "room:" + groupId).archived);
  assert(!JSON.stringify(index).includes(answer));
  await act({ op: "history.list", query: "团队", offset: 0 });
  assert.deepEqual(
    take("historyIndex").items.map((item) => item.id),
    ["room:" + groupId],
  );
  for (const [id, marker] of expected) {
    await act({ op: "history.open", id });
    const record = take("historyRecord");
    assert.equal(record.id, id);
    assert(record.text.includes(marker), id);
    if (id === draftId) assert(record.text.includes("附件"));
    if (id === "room:" + directId) assert(record.text.includes(question));
    assert(!record.text.includes(forbidden));
  }
  for (const id of [
    "private-note",
    "migration",
    "grant:" + uuid(),
    "room:" + uuid(),
    "draft:room:" + directId,
  ])
    await assert.rejects(act({ op: "history.open", id }));
  assert.deepEqual(savedRows(desk.store), rows);
}
async function rejectLegacy(rows) {
  for (const op of [
    "profiles",
    "newTopic",
    "contact",
    "savePerson",
    "deletePerson",
    "team",
    "deleteTeam",
    "draft",
    "editing",
    "oldDraft",
    "begin",
    "abandon",
    "confirm",
    "dispatch",
    "apiResult",
    "context",
    "applyContext",
    "response",
    "resolve",
    "stop",
    "rebindGoal",
    "saveMemory",
    "dropMemory",
    "checkDecision",
    "checkResult",
    "archive",
    "archivePrepare",
    "archiveAck",
    "import",
    "rename",
    "scan",
    "steps",
    "flag",
    "restore",
    "folder",
    "reconcile",
  ]) {
    const nonce = uuid();
    await desk.receive({
      op,
      id: directId,
      nonce,
      token: uuid(),
      origin: directId,
      person: peer,
      profiles: [oldProfile],
      text: forbidden,
      reviewed: true,
      mode: "direct",
      route: { member: "codex", model: "gpt-test" },
    });
    const issue = take("issue");
    assert.equal(issue.op, op);
    assert.equal(issue.nonce, nonce);
    assert.match(issue.text, /查阅|只读/u);
    assert(!JSON.stringify(issue).includes(forbidden));
  }
  assert(
    !events.some(({ event }) =>
      ["prepared", "sent", "api", "saved", "draftFlushed", "historyRecord"].includes(event),
    ),
  );
  assert.deepEqual(savedRows(desk.store), rows);
}

try {
  const { fake, testAgy, calls } = providerFixtures(home, false, { bot: true });
  const bundle = NodePath.join(home, "rpc.mjs");
  if (!app) await bundleNative(root, bundle);
  const { connect, quotaSummary } = app
    ? await load("macos/native/rpc.mjs")
    : await import(NodeURL.pathToFileURL(bundle));
  NodeFS.mkdirSync(NodePath.join(home, ".codex"), { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(home, ".codex/auth.json"), "{}", { mode: 0o600 });
  service = await start(home, port, { codex: fake, agy: testAgy });
  const pair = async () => connect(await session(home, port), port, () => {});
  const rpc = await pair();
  const fixture = seed((await rpc.request("server.getConfig")).environment.environmentId);
  await open(rpc, quotaSummary);
  assert.deepEqual(inbox.bots, []);
  await history(fixture);
  await rejectLegacy(fixture.rows);
  assert.deepEqual(await rpc.request("bots.list"), []);
  assert(!NodeFS.existsSync(calls + ".exec"));
  console.log(
    "PASS imported private and archived group records, attachment notice, unsent drafts and original SQL rows unchanged, legacy writes denied",
  );

  await act({ op: "models" });
  await waitFor(
    () => state.models.some((m) => m.member === "codex" && m.model === "gpt-test"),
    "offline Codex",
  );
  await act({ op: "login", member: "antigravity" });
  await waitFor(
    () => state.models.some((m) => m.member === "antigravity" && m.model === "gemini-test-high"),
    "offline Antigravity",
  );
  for (const enabled of [false, true]) {
    await act({ op: "quota", member: "codex", enabled });
    assert.equal(state.quotas.find((x) => x.id === "codex").enabled, enabled);
  }
  const creation = {
    key: uuid(),
    name: "验收",
    provider: "codex",
    model: "gpt-test",
    color: "#72D9AF",
    waveform: "sine",
  };
  const botId = (await bot("workbench.create", creation)).id;
  assert(botId);
  assert.equal((await bot("workbench.create", creation)).id, botId);
  await bot("workbench.create", { ...creation, name: "不同配置" }, true);
  const turn = {
    botId,
    generation: 1,
    previous: "",
    prompt: "离线收件箱测试",
    thinking_level: "high",
    key: uuid(),
  };
  const jobId = (await bot("workbench.send", turn)).id;
  const pending = inbox.tickets.find((t) => t.jobId === jobId);
  assert(pending.ref && !Object.hasOwn(pending, "token"));
  assert.equal(pending.thinking_level, "high");
  assert(!NodeFS.existsSync(calls + ".exec"));
  await desk.close();
  await open(await pair(), quotaSummary);
  assert.equal(inbox.bots.length, 1);
  assert.equal(inbox.tickets.length, 1);
  const refreshed = inbox.tickets[0];
  assert.equal(refreshed.id, pending.id);
  assert.notEqual(refreshed.ref, pending.ref);
  const approve = { ticketId: pending.id, decision: "approve", ref: pending.ref };
  await bot("approvals.decide", approve, true);
  assert(!NodeFS.existsSync(calls + ".exec"));
  await bot("approvals.decide", { ...approve, ref: refreshed.ref });
  await waitFor(
    () => inbox.jobs.some((j) => j.id === jobId && j.status === "completed"),
    "approved reply",
  );
  const next = { ...turn, previous: jobId, key: uuid(), thinking_level: "low", prompt: "继续核对" };
  const continuation = (await bot("workbench.send", next)).id;
  const ticket = inbox.tickets.find((t) => t.jobId === continuation);
  assert(ticket.prompt.includes("离线任务已完成"));
  assert.equal(ticket.thinking_level, "low");
  await bot("approvals.decide", { ticketId: ticket.id, decision: "reject", ref: ticket.ref });
  const times = [];
  for (let i = 0; i < 40; i++) {
    const at = performance.now();
    const { history: turns } = await bot("workbench.history", { jobId: continuation });
    times.push(performance.now() - at);
    assert.deepEqual(
      turns.map((t) => t.message),
      [turn.prompt, next.prompt],
    );
    assert.deepEqual(
      turns.map((t) => t.thinking_level),
      ["high", "low"],
    );
  }
  await history(fixture);
  assert.deepEqual(
    NodeFS.readFileSync(calls + ".exec", "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [['model_reasoning_effort="high"']],
  );
  assert(!NodeFS.readFileSync(calls, "utf8").includes("turn/start"));
  console.log(
    "PASS isolated model discovery, quota, reconnect, stale reference refusal, exactly one approved send and 40 history reads, p95",
    times.sort((a, b) => a - b)[37].toFixed(2),
    "ms",
  );
} finally {
  await desk?.close();
  await stopChild(service);
  NodeFS.rmSync(home, { recursive: true, force: true });
}
