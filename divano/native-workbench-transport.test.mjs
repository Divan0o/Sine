import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import * as NodeTest from "node:test";
import { MAX_INFLIGHT_REQUESTS, createWorkbenchClient } from "./macos/Packaging/workbenchAgent.mjs";

function createFakeChild() {
  const child = new NodeEvents.EventEmitter();
  const stdin = new NodeStream.PassThrough();
  const stdout = new NodeStream.PassThrough();
  const writtenLines = [];
  const killSignals = [];
  const waiters = [];
  let stdinBuffer = "";
  let stdinEnded = false;

  stdin.on("data", (chunk) => {
    stdinBuffer += chunk.toString("utf8");
    let nl;
    while ((nl = stdinBuffer.indexOf("\n")) !== -1) {
      const line = stdinBuffer.slice(0, nl);
      stdinBuffer = stdinBuffer.slice(nl + 1);
      if (line.length > 0) {
        const parsed = JSON.parse(line);
        writtenLines.push(parsed);
        waiters.shift()?.(parsed);
      }
    }
  });

  const origEnd = stdin.end.bind(stdin);
  stdin.end = (...args) => {
    stdinEnded = true;
    return origEnd(...args);
  };

  child.stdin = stdin;
  child.stdout = stdout;
  child.killed = false;
  child.kill = (signal) => {
    killSignals.push(signal);
    child.killed = true;
    return true;
  };

  return {
    child,
    stdin,
    stdout,
    writtenLines,
    killSignals,
    get stdinEnded() {
      return stdinEnded;
    },
    sendLine(obj) {
      stdout.write(JSON.stringify(obj) + "\n");
    },
    nextRequest() {
      if (writtenLines.length > 0) return Promise.resolve(writtenLines[writtenLines.length - 1]);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

NodeTest.test(
  "failed spawn fails closed without implicit retry and allows explicit sine.status reconnect",
  async () => {
    const spawnCalls = [];
    const healthy = createFakeChild();
    const partialChild = {
      stdin: new NodeStream.PassThrough(),
      stdout: null,
      killed: false,
      killSignals: [],
      kill(signal) {
        this.killSignals.push(signal);
        this.killed = true;
      },
    };
    let attempt = 0;

    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: (executable, args, options) => {
        spawnCalls.push({ executable, args, options });
        attempt += 1;
        if (attempt === 1) throw new Error("spawn EACCES");
        if (attempt === 2) return partialChild;
        return healthy.child;
      },
    });

    const first = await client.call("sine.list_bots", {});
    NodeAssert.deepEqual(first, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(client.pendingCount, 0);
    NodeAssert.equal(spawnCalls.length, 1);

    const nonStatusRetry = await client.call("sine.list_bots", {});
    NodeAssert.deepEqual(nonStatusRetry, { ok: false, reason: "offline" });
    NodeAssert.equal(spawnCalls.length, 1);

    const partialAttempt = await client.call("sine.status", {});
    NodeAssert.deepEqual(partialAttempt, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(spawnCalls.length, 2);
    NodeAssert.deepEqual(partialChild.killSignals, ["SIGTERM"]);

    const statusPromise = client.call("sine.status", {});
    NodeAssert.equal(spawnCalls.length, 3);
    NodeAssert.equal(client.isClosed, false);
    NodeAssert.deepEqual(spawnCalls[2], {
      executable: "/fake/SineAgent",
      args: [],
      options: {
        env: {},
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      },
    });

    const req = await healthy.nextRequest();
    NodeAssert.equal(req.tool, "sine.status");
    healthy.sendLine({ id: req.id, ok: true, data: { connectionId: "conn-3" } });

    NodeAssert.deepEqual(await statusPromise, { ok: true, data: { connectionId: "conn-3" } });
    NodeAssert.equal(client.pendingCount, 0);
    client.close();
  },
);

NodeTest.test(
  "disconnect clears pending without replay and only explicit sine.status obtains a new connection",
  async () => {
    const children = [createFakeChild(), createFakeChild()];
    let index = 0;

    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => children[index++].child,
    });

    const s1 = client.call("sine.status", {});
    const req1 = children[0].writtenLines[0];
    children[0].sendLine({ id: req1.id, ok: true, data: { connectionId: "conn-1" } });
    NodeAssert.deepEqual(await s1, { ok: true, data: { connectionId: "conn-1" } });

    const inflight = client.call("sine.list_bots", {});
    NodeAssert.equal(client.pendingCount, 1);
    const oldReq = children[0].writtenLines[1];

    children[0].child.emit("close");
    NodeAssert.deepEqual(await inflight, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(client.pendingCount, 0);
    NodeAssert.equal(children[0].stdinEnded, true);
    NodeAssert.deepEqual(children[0].killSignals, ["SIGTERM"]);

    const blocked = await client.call("sine.list_bots", {});
    NodeAssert.deepEqual(blocked, { ok: false, reason: "offline" });
    NodeAssert.equal(index, 1);

    const s2 = client.call("sine.status", {});
    NodeAssert.equal(index, 2);
    NodeAssert.equal(children[1].writtenLines.length, 1);
    const req2 = children[1].writtenLines[0];
    NodeAssert.equal(req2.tool, "sine.status");
    NodeAssert.notEqual(req2.id, oldReq.id);
    NodeAssert.notEqual(req2.id, req1.id);

    children[1].sendLine({ id: req2.id, ok: true, data: { connectionId: "conn-2" } });
    NodeAssert.deepEqual(await s2, { ok: true, data: { connectionId: "conn-2" } });
    NodeAssert.equal(children[1].writtenLines.length, 1);
    client.close();
  },
);

NodeTest.test(
  "generation isolates late events, partial frames, and stale write errors from previous child",
  async () => {
    const first = createFakeChild();
    const second = createFakeChild();
    let staleWriteCallback = null;
    const origWrite = first.stdin.write.bind(first.stdin);
    first.stdin.write = (chunk, encoding, cb) => {
      staleWriteCallback = cb;
      return origWrite(chunk, encoding, () => {});
    };

    let index = 0;
    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => (index++ === 0 ? first.child : second.child),
    });

    const p1 = client.call("sine.status", {});
    first.stdout.write('{"id":1,"ok":tr');
    first.stdout.emit("end");
    NodeAssert.deepEqual(await p1, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(typeof staleWriteCallback, "function");

    const p2 = client.call("sine.status", {});
    const req2 = second.writtenLines[0];
    NodeAssert.equal(client.isClosed, false);
    NodeAssert.equal(client.pendingCount, 1);

    let p2Settled = false;
    p2.then(() => {
      p2Settled = true;
    });

    first.stdout.write(JSON.stringify({ id: req2.id, ok: true, data: { spoofed: true } }) + "\n");
    first.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ id: req2.id, ok: true, data: { direct: true } }) + "\n"),
    );
    first.child.emit("error", new Error("late child error"));
    first.stdin.emit("error", new Error("late stdin error"));
    first.stdout.emit("error", new Error("late stdout error"));
    first.stdout.emit("end");
    first.child.emit("close");
    first.child.emit("exit", 1);
    staleWriteCallback(new Error("late EPIPE"));

    await Promise.resolve();
    NodeAssert.equal(p2Settled, false);
    NodeAssert.equal(client.isClosed, false);
    NodeAssert.equal(client.pendingCount, 1);

    second.sendLine({ id: req2.id, ok: true, data: { connectionId: "gen-2" } });
    NodeAssert.deepEqual(await p2, { ok: true, data: { connectionId: "gen-2" } });
    NodeAssert.equal(client.pendingCount, 0);
    client.close();
  },
);

NodeTest.test(
  "timeout ignores late response without closing connection and unknown id fails closed",
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fake = createFakeChild();
    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => fake.child,
      requestTimeoutMs: 25,
    });

    const initial = client.call("sine.status", {});
    t.mock.timers.tick(25);
    const timedOut = await initial;
    NodeAssert.deepEqual(timedOut, { ok: false, reason: "timeout" });
    NodeAssert.equal(client.isClosed, false);
    NodeAssert.equal(client.pendingCount, 0);

    const req1 = fake.writtenLines[0];
    const received = NodeEvents.once(fake.stdout, "data");
    fake.sendLine({ id: req1.id, ok: true, data: { late: true } });
    await received;
    NodeAssert.equal(client.isClosed, false);

    const okPromise = client.call("sine.list_bots", {});
    const req2 = fake.writtenLines[1];
    fake.sendLine({ id: req2.id, ok: true, data: { bots: [] } });
    NodeAssert.deepEqual(await okPromise, { ok: true, data: { bots: [] } });

    const pending = client.call("sine.list_bots", {});
    fake.sendLine({ id: 999, ok: true, data: {} });
    NodeAssert.deepEqual(await pending, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(client.pendingCount, 0);
  },
);

NodeTest.test(
  "framing handles fragmented multibyte UTF-8, CRLF, and batched responses",
  async () => {
    const fake = createFakeChild();
    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => fake.child,
    });

    const p1 = client.call("sine.status", {});
    const p2 = client.call("sine.list_bots", {});
    const req1 = fake.writtenLines[0];
    const req2 = fake.writtenLines[1];

    const payload = Buffer.from(
      JSON.stringify({ id: req1.id, ok: true, data: { message: "工作台已连接" } }) +
        "\r\n" +
        JSON.stringify({ id: req2.id, ok: true, data: { count: 2 } }) +
        "\n",
      "utf8",
    );
    for (let i = 0; i < payload.length; i += 3) {
      fake.stdout.write(payload.subarray(i, i + 3));
    }

    NodeAssert.deepEqual(await p1, { ok: true, data: { message: "工作台已连接" } });
    NodeAssert.deepEqual(await p2, { ok: true, data: { count: 2 } });
    NodeAssert.equal(client.pendingCount, 0);
    client.close();
  },
);

NodeTest.test(
  "terminal close cleans up pending and forbids any future sine.status spawn",
  async () => {
    let spawns = 0;
    const fake = createFakeChild();
    const connected = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => {
        spawns += 1;
        return fake.child;
      },
    });

    const inflight = connected.call("sine.status", {});
    NodeAssert.equal(connected.pendingCount, 1);
    connected.close();
    connected.close();
    NodeAssert.deepEqual(await inflight, { ok: false, reason: "offline" });
    NodeAssert.equal(connected.isClosed, true);
    NodeAssert.equal(connected.pendingCount, 0);
    NodeAssert.equal(fake.stdinEnded, true);
    NodeAssert.deepEqual(fake.killSignals, ["SIGTERM"]);
    NodeAssert.deepEqual(await connected.call("sine.status", {}), { ok: false, reason: "offline" });
    NodeAssert.equal(spawns, 1);

    let disconnectedSpawns = 0;
    const secondFake = createFakeChild();
    const afterDisconnect = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => {
        disconnectedSpawns += 1;
        return secondFake.child;
      },
    });
    const p = afterDisconnect.call("sine.status", {});
    secondFake.child.emit("exit", 1);
    NodeAssert.deepEqual(await p, { ok: false, reason: "offline" });
    afterDisconnect.close();
    NodeAssert.deepEqual(await afterDisconnect.call("sine.status", {}), {
      ok: false,
      reason: "offline",
    });
    NodeAssert.equal(disconnectedSpawns, 1);

    let neverSpawns = 0;
    const preClosed = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => {
        neverSpawns += 1;
        return createFakeChild().child;
      },
    });
    preClosed.close();
    NodeAssert.deepEqual(await preClosed.call("sine.status", {}), { ok: false, reason: "offline" });
    NodeAssert.equal(neverSpawns, 0);
  },
);

NodeTest.test(
  "oversize request does not spawn or write and oversize child line fails closed",
  async () => {
    let spawns = 0;
    const fake = createFakeChild();
    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => {
        spawns += 1;
        return fake.child;
      },
      maxRequestBytes: 96,
      maxChildLineBytes: 96,
    });

    const oversizeBeforeSpawn = await client.call("sine.status", { padding: "x".repeat(120) });
    NodeAssert.deepEqual(oversizeBeforeSpawn, { ok: false, reason: "too_large" });
    NodeAssert.equal(spawns, 0);

    const s = client.call("sine.status", {});
    NodeAssert.equal(spawns, 1);
    const req1 = fake.writtenLines[0];
    fake.sendLine({ id: req1.id, ok: true, data: { ok: true } });
    NodeAssert.deepEqual(await s, { ok: true, data: { ok: true } });

    const oversizeConnected = await client.call("sine.list_bots", { padding: "y".repeat(120) });
    NodeAssert.deepEqual(oversizeConnected, { ok: false, reason: "too_large" });
    NodeAssert.equal(fake.writtenLines.length, 1);
    NodeAssert.equal(client.isClosed, false);

    const pending = client.call("sine.list_bots", {});
    fake.stdout.write("a".repeat(120));
    NodeAssert.deepEqual(await pending, { ok: false, reason: "offline" });
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(client.pendingCount, 0);
  },
);

NodeTest.test(
  "busy limit and malformed response clean up pending and allow explicit sine.status reconnect",
  async () => {
    const first = createFakeChild();
    const second = createFakeChild();
    let index = 0;
    const client = createWorkbenchClient({
      executable: "/fake/SineAgent",
      spawn: () => (index++ === 0 ? first.child : second.child),
    });

    const inflight = [];
    for (let i = 0; i < MAX_INFLIGHT_REQUESTS; i++) {
      inflight.push(client.call("sine.list_bots", {}));
    }
    NodeAssert.equal(client.pendingCount, MAX_INFLIGHT_REQUESTS);

    const busy = await client.call("sine.list_bots", {});
    NodeAssert.deepEqual(busy, { ok: false, reason: "busy" });
    NodeAssert.equal(first.writtenLines.length, MAX_INFLIGHT_REQUESTS);

    first.stdout.write("{not-json\n");
    const outcomes = await Promise.all(inflight);
    for (const outcome of outcomes) {
      NodeAssert.deepEqual(outcome, { ok: false, reason: "offline" });
    }
    NodeAssert.equal(client.isClosed, true);
    NodeAssert.equal(client.pendingCount, 0);

    const reconnect = client.call("sine.status", {});
    const req = second.writtenLines[0];
    second.sendLine({ id: req.id, ok: true, data: { connectionId: "fresh" } });
    NodeAssert.deepEqual(await reconnect, { ok: true, data: { connectionId: "fresh" } });
    client.close();
  },
);
