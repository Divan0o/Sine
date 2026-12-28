// Exercise the production bootstrap and private pipe with isolated HOME and offline peers.
// No application launch, production pairing, live token or installed provider access.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodeNet from "node:net";
import * as NodeEvents from "node:events";
import * as NodeAssert from "node:assert";
import { providerFixtures } from "./verify-providers.mjs";

const { strict: assert } = NodeAssert;
const app = process.argv[2];
assert(app && NodePath.isAbsolute(app) && app.endsWith(".app"));
NodeChildProcess.execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
const dir = NodePath.join(app, "Contents/Resources");
const runtime = NodePath.join(app, "Contents/MacOS/node");
const output = NodeChildProcess.execFileSync(
  "/usr/bin/otool",
  ["-L", NodePath.join(app, "Contents/MacOS/DivanoDesk")],
  { encoding: "utf8" },
);
assert(!output.includes("WebKit.framework"));
const assets = NodePath.join(dir, "apps/web/dist");
assert(
  !NodeFS.readdirSync(assets, { recursive: true }).some(
    (file) => file.endsWith(".js") || file.endsWith(".mjs"),
  ),
);
assert(!NodeFS.existsSync(NodePath.join(dir, "divano/macos/bridge.js")));
const marker = NodeFS.readFileSync(NodePath.join(assets, "index.html"), "utf8");
assert(marker.includes("sine-native") && !marker.includes("<script"));
console.log("PASS signed native client without WebKit linkage or web renderer assets");
const reservation = NodeNet.createServer();
reservation.listen(0, "127.0.0.1");
await NodeEvents.once(reservation, "listening");
const port = reservation.address().port;
const home = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "sine-pipe-"));
let child, end;
try {
  reservation.close();
  await NodeEvents.once(reservation, "close");
  const { fake, testAgy, calls } = providerFixtures(home, false, { bot: true });
  NodeFS.mkdirSync(NodePath.join(home, ".codex"), { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(home, ".codex/auth.json"), "{}", { mode: 0o600 });
  const boot =
    'import {serveDesktop} from "./divano/macos/host.mjs"; await serveDesktop(process.env.HOME,' +
    port +
    "," +
    JSON.stringify({ codex: fake, agy: testAgy }) +
    ");";
  // Release the host stdin in the launch gap, then immediately reuse the exact same port.
  // The child belongs to this test and starts with a throwaway HOME, including the CLI fixtures.
  for (const delay of [0, 70, 260, 750]) {
    const probe = NodeChildProcess.spawn(runtime, ["--input-type=module", "-e", boot], {
      cwd: dir,
      env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    probe.stderr.resume();
    probe.stdout.resume();
    probe.stdin.on("error", () => {});
    const closed = NodeEvents.once(probe, "exit");
    const timeout = setTimeout(() => {
      if (probe.exitCode === null) probe.kill("SIGTERM");
    }, 12000);
    try {
      await new Promise((ok) => setTimeout(ok, delay));
      probe.stdin.end();
      const [code, signal] = await closed;
      assert.equal(signal, null);
      assert.equal(code, 0);
    } finally {
      clearTimeout(timeout);
    }
    const free = NodeNet.createServer();
    free.listen(port, "127.0.0.1");
    await NodeEvents.once(free, "listening");
    await new Promise((ok) => free.close(ok));
  }
  console.log("PASS 4 mid-start host EOFs release the same loopback port before relaunch");
  child = NodeChildProcess.spawn(runtime, ["--input-type=module", "-e", boot], {
    cwd: dir,
    env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  end = NodeEvents.once(child, "exit");
  child.stderr.on("data", (d) => process.stderr.write(String(d).slice(0, 390)));
  const input = NodeReadline.createInterface({ input: child.stdout });
  const packets = input[Symbol.asyncIterator]();
  let state,
    inbox,
    ready = false;
  const profile = {
    id: crypto.randomUUID(),
    name: "Local fixture",
    model: "offline-only",
    base: "http://127.0.0.1:1",
    protocol: "chat",
    levels: ["high"],
  };
  const post = (action) => child.stdin.write(JSON.stringify({ type: "native", action }) + "\n");
  const timeout = setTimeout(() => child.stdin.end(), 45_000);
  timeout.unref();
  async function receive(match, label, allowedIssue) {
    while (true) {
      const { done, value: line } = await packets.next();
      assert(!done, "Host ended before " + label);
      const packet = JSON.parse(line);
      assert(!line.includes("/pair#token=") && !line.includes("wsTicket="));
      if (packet.type === "error") throw Error(packet.reason);
      if (packet.event === "issue") assert.equal(packet.data.op, allowedIssue, label);
      if (packet.event === "state") {
        assert(ready, "a pre-open snapshot could consume a reconnecting draft");
        state = packet.data;
        assert.equal(state.rooms.length, 0);
        assert(!state.models.some((model) => ["api", "gemini"].includes(model.member)));
        assert(!line.includes(profile.id));
      }
      if (packet.event === "botInbox") {
        assert(ready);
        inbox = packet.data;
        assert.equal(inbox.issue, undefined);
        assert(!inbox.tickets.some((t) => Object.hasOwn(t, "token")));
      }
      assert(!["prepared", "sent", "api", "draftFlushed"].includes(packet.event), label);
      if (match(packet)) return packet.data;
    }
  }
  async function bot(method, fields, blocked = false) {
    const requestId = crypto.randomUUID();
    post({ op: "bot", requestId, method, ...fields });
    const result = await receive(
      (p) => p.event === "botResult" && p.data.requestId === requestId,
      method,
    );
    if (blocked) assert(result.issue, method);
    else assert.equal(result.issue, undefined, method);
    return result;
  }
  await receive((p) => p.type === "open" && p.owned, "owned host");
  ready = true;
  post({ op: "hello", profiles: [profile], archive: { enabled: false } });
  await receive(
    () => inbox && state?.models.some((m) => m.member === "codex" && m.model === "gpt-test"),
    "hello",
  );
  post({ op: "history.list", query: "", offset: 0 });
  const index = await receive((p) => p.event === "historyIndex", "empty history");
  assert.deepEqual(index.items, []);
  assert.equal(index.more, false);
  assert.deepEqual(inbox.bots, []);
  assert.deepEqual(inbox.tickets, []);
  const html = await (await fetch("http://127.0.0.1:" + port + "/", { redirect: "error" })).text();
  assert.equal(html, marker);
  const nonce = crypto.randomUUID();
  for (const action of [
    {
      op: "begin",
      nonce,
      id: "",
      mode: "direct",
      project: crypto.randomUUID(),
      text: "已停用",
      route: { member: "codex", model: "gpt-test" },
    },
    { op: "dispatch", nonce, token: crypto.randomUUID() },
    {
      op: "draft",
      id: "",
      text: "不要写入旧草稿",
      draftRevision: crypto.randomUUID(),
      flushToken: crypto.randomUUID(),
    },
  ]) {
    post(action);
    const refused = await receive((p) => p.event === "issue", action.op, action.op);
    assert.match(refused.text, /查阅|只读/u);
    for (const privateField of [action.text, action.token, action.flushToken].filter(Boolean))
      assert(!JSON.stringify(refused).includes(privateField));
  }
  const creation = {
    key: crypto.randomUUID(),
    name: "离线回放",
    provider: "codex",
    model: "gpt-test",
    waveform: "sine",
    color: "#72D9AF",
  };
  const botId = (await bot("workbench.create", creation)).id;
  assert(botId);
  assert.equal((await bot("workbench.create", creation)).id, botId);
  assert.deepEqual(
    inbox.bots.map((b) => b.id),
    [botId],
  );
  const turn = {
    botId,
    generation: 1,
    previous: "",
    key: crypto.randomUUID(),
    prompt: "离线收件箱测试",
    thinking_level: "high",
  };
  const jobId = (await bot("workbench.send", turn)).id;
  assert(jobId);
  assert.equal((await bot("workbench.send", turn)).id, jobId);
  assert.equal(inbox.tickets.length, 1);
  const ticket = inbox.tickets[0];
  assert.equal(ticket.jobId, jobId);
  assert.equal(ticket.thinking_level, "high");
  assert.equal(ticket.prompt, turn.prompt);
  assert(ticket.ref && ticket.id);
  const approval = { ticketId: ticket.id, ref: ticket.ref, decision: "approve" };
  await bot("approvals.decide", { ...approval, ref: crypto.randomUUID() }, true);
  assert(!NodeFS.existsSync(calls + ".exec"));
  await bot("approvals.decide", approval);
  const completed = () => inbox.jobs.find((j) => j.id === jobId)?.status === "completed";
  if (!completed()) await receive(completed, "approved job");
  await bot("approvals.decide", approval, true);
  const { history } = await bot("workbench.history", { jobId });
  assert.equal(history.length, 1);
  assert.equal(history[0].message, turn.prompt);
  assert.equal(history[0].reply, "离线任务已完成");
  assert.equal(history[0].thinking_level, "high");
  assert.equal(inbox.tickets.length, 0);
  assert.deepEqual(
    NodeFS.readFileSync(calls + ".exec", "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line)),
    [['model_reasoning_effort="high"']],
  );
  // Exercise the signed host, scoped WS route and ticket projection together.
  // This run stops before the planning call, even with automatic handoffs opted in.
  const worker = async (name) =>
    (
      await bot("workbench.create", {
        ...creation,
        key: crypto.randomUUID(),
        name,
        role: "worker",
      })
    ).id;
  const request = {
    key: crypto.randomUUID(),
    botId,
    goal: "离线协作检查",
    workers: [{ botId: await worker("离线执行"), files: [] }],
    reviewerId: await worker("离线评审"),
    repo: "",
    check: "test",
    auto: true,
  };
  const { preflight } = await bot("workbench.startProject", { ...request, previewOnly: true });
  assert.equal(preflight.first, 2);
  assert.equal(preflight.sends, 3);
  assert.equal(inbox.tickets.length, 0);
  assert.equal(inbox.projects.length, 0);
  request.expected = preflight.pin;
  const root = (await bot("workbench.startProject", request)).id;
  assert(root);
  assert.equal((await bot("workbench.startProject", request)).id, root);
  const { expected: pin, ...lostAck } = request;
  assert.equal(pin, preflight.pin);
  assert.equal((await bot("workbench.startProject", { ...lostAck, previewOnly: true })).id, root);
  const summary = inbox.projects.find((item) => item.id === root);
  assert.equal(summary.state, "planning");
  assert.equal(inbox.tickets.length, 1);
  assert.equal(inbox.tickets[0].jobId, root);
  const { project } = await bot("workbench.getProject", { root });
  assert.equal(project.rows.length, 1);
  assert.equal(project.revision, summary.revision);
  assert(!/token|repo|config|binding|scope_json|\/Users\//i.test(JSON.stringify(project)));
  await bot("workbench.setProjectState", {
    root,
    key: crypto.randomUUID(),
    revision: project.revision,
    choice: "cancel",
  });
  assert.equal(inbox.projects.find((item) => item.id === root).state, "cancelled");
  assert.equal(inbox.tickets.length, 0);
  assert.equal(
    NodeFS.readFileSync(calls + ".exec", "utf8")
      .trim()
      .split("\n").length,
    1,
  );
  console.log(
    "PASS signed project planning, idempotent authorization, local detail and zero-send cancellation",
  );
  assert(!NodeFS.readFileSync(calls, "utf8").includes("turn/start"));
  clearTimeout(timeout);
  console.log(
    "PASS private pipe, hello barrier, no old assistant writes, offline Bot creation, effort, single authorized dispatch, duplicate refusal and exact signed history",
  );
} finally {
  if (child?.exitCode === null) {
    child.stdin.end();
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGTERM");
    }, 8000);
    timer.unref();
    await end;
    clearTimeout(timer);
  }
  NodeFS.rmSync(home, { recursive: true, force: true });
}
