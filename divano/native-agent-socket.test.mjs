import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { AgentSocket } from "../apps/sine/src/bot/agentSocket.ts";

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Build one kernel UID verifier per test process. The CLI reads stdin, while
// the agent passes descriptor 3. The signed relay and its code identity are
// exercised separately in native-agent-peer. Keep the production deadline.
let verifierDir, validTool;
NodeTest.before(() => {
  verifierDir = NodeFS.mkdtempSync(
    NodePath.join(NodeFS.realpathSync.native(NodeOS.tmpdir()), "sine-peer-"),
  );
  const helper = NodePath.join(verifierDir, "sine");
  NodeChildProcess.execFileSync("/usr/bin/clang", [
    "-O2",
    "-Wall",
    "-Wextra",
    "-Werror",
    "divano/macos/Packaging/sine.c",
    "-o",
    helper,
  ]);
  validTool = NodePath.join(verifierDir, "peer");
  NodeFS.writeFileSync(
    validTool,
    `#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = "--peer" ] || exit 2\nexec ${shellQuote(helper)} --peer <&3\n`,
    { mode: 0o700 },
  );
  // A file on the expected descriptor must never be accepted as a socket.
  const regular = NodeFS.openSync(validTool, "r");
  try {
    const denied = NodeChildProcess.spawnSync(validTool, ["--peer"], {
      stdio: ["ignore", "pipe", "ignore", regular],
      env: {},
    });
    NodeAssert.equal(denied.status, 1);
    NodeAssert.equal(denied.stdout.length, 0);
  } finally {
    NodeFS.closeSync(regular);
  }
});
NodeTest.after(() => {
  if (verifierDir) NodeFS.rmSync(verifierDir, { recursive: true, force: true });
});

function makeFixture(t, longPath = false) {
  const base = longPath ? "/private/tmp" : NodeFS.realpathSync.native(NodeOS.tmpdir());
  const prefix = longPath ? "中文目录".repeat(8) : "sine-agent-";
  const dir = NodeFS.mkdtempSync(NodePath.join(base, prefix));
  const root = NodePath.join(dir, "vault");
  NodeFS.mkdirSync(root, { mode: 0o700 });
  const tools = NodePath.join(dir, "tools");
  NodeFS.mkdirSync(tools, { mode: 0o700 });
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const writeChecker = (name, jsBody, mode = 0o700) => {
    const file = NodePath.join(tools, name);
    const script = [
      "#!/bin/sh",
      'if [ "$#" -ne 1 ] || [ "$1" != "--peer" ]; then exit 2; fi',
      `exec ${shellQuote(process.execPath)} -e ${shellQuote(jsBody)}`,
    ].join("\n");
    NodeFS.writeFileSync(file, script + "\n", { mode });
    NodeFS.chmodSync(file, mode);
    return file;
  };
  return { dir, root, tools, validTool, writeChecker };
}

function openClient(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(socketPath);
    let buffer = "";
    let closed = false;
    const closePromise = new Promise((done) => socket.once("close", () => done()));
    const waiters = [];
    const lines = [];
    const pushLine = (line) => {
      if (waiters.length) waiters.shift().resolve(line);
      else lines.push(line);
    };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        pushLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    });
    socket.once("close", () => {
      closed = true;
      while (waiters.length) waiters.shift().reject(new Error("closed"));
    });
    socket.on("error", () => {});
    socket.once("connect", () =>
      resolve({
        socket,
        isClosed: () => closed,
        closed: closePromise,
        nextLine: () =>
          lines.length
            ? Promise.resolve(lines.shift())
            : closed
              ? Promise.reject(new Error("closed"))
              : new Promise((res, rej) => waiters.push({ resolve: res, reject: rej })),
        send: (value) =>
          socket.write(
            typeof value === "string" || Buffer.isBuffer(value)
              ? value
              : JSON.stringify(value) + "\n",
          ),
      }),
    );
    socket.once("error", reject);
  });
}

async function waitClosed(socket, timeoutMs = 1500) {
  if (socket.closed) return;
  await new Promise((resolve, reject) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const expired = () => {
      socket.off("close", closed);
      reject(new Error("close timeout"));
    };
    const closed = () => {
      deadline.removeEventListener("abort", expired);
      resolve();
    };
    deadline.addEventListener("abort", expired, { once: true });
    socket.once("close", closed);
  });
}

NodeTest.test(
  "agent.sock enforces UID check, concurrency 5, out-of-order pipelining, and prompt close",
  async (t) => {
    const f = makeFixture(t);
    let connects = 0;
    let closedCount = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const order = [];
    const fifth = Promise.withResolvers();
    const server = new AgentSocket(f.root, f.validTool, () => {
      connects++;
      return {
        request: async (tool, args) => {
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          if (args.label === "e") fifth.resolve();
          else await fifth.promise;
          order.push(args.label);
          inFlight--;
          return { tool, label: args.label };
        },
        close: () => {
          closedCount++;
        },
      };
    });
    t.after(() => server.close());
    await server.start();

    NodeAssert.equal(NodePath.basename(server.path), "agent.sock");
    NodeAssert.equal(NodeFS.statSync(server.path).mode & 0o777, 0o600);

    const client = await openClient(server.path);
    const requests = [
      { id: 10, tool: "op", args: { label: "a" } },
      { id: 2, tool: "op", args: { label: "b" } },
      { id: 5, tool: "op", args: { label: "c" } },
      { id: 1, tool: "op", args: { label: "d" } },
      { id: 7, tool: "op", args: { label: "e" } },
      { id: 3, tool: "op", args: { label: "f" } },
      { id: 9, tool: "op", args: { label: "g" } },
      { id: 4, tool: "op", args: { label: "h" } },
    ];
    client.send(requests.map((r) => JSON.stringify(r) + "\n").join(""));

    const replies = [];
    for (let i = 0; i < requests.length; i++) replies.push(JSON.parse(await client.nextLine()));

    NodeAssert.equal(connects, 1);
    NodeAssert.equal(maxInFlight, 5);
    NodeAssert.equal(order[0], "e");
    NodeAssert.deepEqual(
      replies.map((r) => r.id).sort((a, b) => a - b),
      requests.map((r) => r.id).sort((a, b) => a - b),
    );
    for (const r of replies) NodeAssert.equal(r.ok, true);

    client.socket.end();
    await waitClosed(client.socket);
    await t.waitFor(() => NodeAssert.ok(closedCount === 1), { interval: 10, timeout: 1500 });
    NodeAssert.equal(closedCount, 1);
  },
);

NodeTest.test(
  "errors, circular values, and oversized responses return {id,ok:false} without raw info",
  async (t) => {
    const f = makeFixture(t);
    const server = new AgentSocket(f.root, f.validTool, () => ({
      request: (tool) => {
        if (tool === "sync") throw new Error("/secret/path token=supersecret");
        if (tool === "reject") return Promise.reject(new Error("raw sqlite failure"));
        if (tool === "circular") {
          const obj = {};
          obj.self = obj;
          return Promise.resolve(obj);
        }
        if (tool === "huge") return Promise.resolve("x".repeat(65536));
        if (tool === "undef") return Promise.resolve(undefined);
        return Promise.resolve("ok");
      },
      close: () => {},
    }));
    t.after(() => server.close());
    await server.start();

    const client = await openClient(server.path);
    for (const [id, tool] of [
      [1, "sync"],
      [2, "reject"],
      [3, "circular"],
      [4, "huge"],
    ]) {
      client.send({ id, tool, args: {} });
      const raw = await client.nextLine();
      NodeAssert.deepEqual(JSON.parse(raw), { id, ok: false });
      NodeAssert.doesNotMatch(raw, /secret|sqlite|circular/u);
    }
    client.send({ id: 5, tool: "undef", args: {} });
    NodeAssert.deepEqual(JSON.parse(await client.nextLine()), { id: 5, ok: true, data: null });
    client.send({ id: 6, tool: "ok", args: {} });
    NodeAssert.deepEqual(JSON.parse(await client.nextLine()), { id: 6, ok: true, data: "ok" });
    client.socket.destroy();
    await waitClosed(client.socket);
  },
);

for (const [label, body] of [
  ["wrong uid", 'process.stdout.write((process.getuid()+1)+"\\n");'],
  ["missing newline", "process.stdout.write(String(process.getuid()));"],
  ["extra line", 'process.stdout.write(process.getuid()+"\\nextra\\n");'],
  ["stdout flood", 'process.stdout.write("1".repeat(256));'],
  ["nonzero exit", "process.exit(1);"],
  ["timeout", "setTimeout(()=>{},5000);"],
]) {
  NodeTest.test("peer check rejects " + label + " without calling connect", async (t) => {
    const f = makeFixture(t);
    const tool = f.writeChecker("bad-peer", body);
    let connects = 0;
    const server = new AgentSocket(f.root, tool, () => {
      connects++;
      return { request: async () => null, close: () => {} };
    });
    t.after(() => server.close());
    await server.start();

    const client = await openClient(server.path);
    client.send({ id: 1, tool: "ping", args: {} });
    await waitClosed(client.socket, 3000);
    NodeAssert.equal(connects, 0);
  });
}

NodeTest.test(
  "malformed frames, UTF-8 errors, oversized lines, and repeated IDs close session",
  async (t) => {
    const f = makeFixture(t);
    let calls = 0;
    const slow = Promise.withResolvers();
    let closedCount = 0;
    const server = new AgentSocket(f.root, f.validTool, () => ({
      request: async (tool, args) => {
        calls++;
        if (tool === "slow") await slow.promise;
        return args.v ?? "ok";
      },
      close: () => {
        closedCount++;
      },
    }));
    t.after(() => server.close());
    await server.start();

    // Exact 65536-byte line succeeds, and split multi-byte UTF-8 succeeds.
    const exactClient = await openClient(server.path);
    const prefix = '{"id":1,"tool":"echo","args":{"v":"';
    const suffix = '"}}\n';
    const pad = 65536 - Buffer.byteLength(prefix) - Buffer.byteLength(suffix);
    exactClient.send(prefix + "a".repeat(pad) + suffix);
    const exactReply = JSON.parse(await exactClient.nextLine());
    NodeAssert.equal(exactReply.id, 1);
    NodeAssert.equal(exactReply.ok, true);
    NodeAssert.equal(exactReply.data.length, pad);

    const utf8Line = Buffer.from(
      JSON.stringify({ id: 2, tool: "echo", args: { v: "你好" } }) + "\n",
    );
    const splitAt = utf8Line.indexOf(0xe4) + 1;
    await new Promise((resolve, reject) => {
      exactClient.socket.write(utf8Line.subarray(0, splitAt), (error) =>
        error ? reject(error) : resolve(),
      );
    });
    exactClient.send(utf8Line.subarray(splitAt));
    NodeAssert.deepEqual(JSON.parse(await exactClient.nextLine()), {
      id: 2,
      ok: true,
      data: "你好",
    });
    exactClient.socket.destroy();
    await waitClosed(exactClient.socket);

    const badInputs = [
      "not-json\n",
      Buffer.from([0x7b, 0xff, 0x0a]),
      "\n",
      '{"id":1,"tool":"a","args":{}}\r\n',
      '{"id":1,"tool":"a","args":{},"extra":1}\n',
      '{"id":1,"tool":"a","args":{},"__proto__":{}}\n',
      '{"id":1,"tool":"a"}\n',
      '{"id":0,"tool":"a","args":{}}\n',
      '{"id":-1,"tool":"a","args":{}}\n',
      '{"id":1.5,"tool":"a","args":{}}\n',
      '{"id":9007199254740992,"tool":"a","args":{}}\n',
      '{"id":"1","tool":"a","args":{}}\n',
      '{"id":1,"tool":"","args":{}}\n',
      '{"id":1,"tool":"a\\nb","args":{}}\n',
      '{"id":1,"tool":"a","args":null}\n',
      '{"id":1,"tool":"a","args":[]}\n',
      '{"id":1,"tool":"a","args":"x"}\n',
      prefix + "a".repeat(pad + 1) + suffix,
      '{"id":1,"tool":"a","args":{"v":"' + "你".repeat(22000) + '"}}\n',
    ];
    for (const payload of badInputs) {
      const c = await openClient(server.path);
      c.send(payload);
      await waitClosed(c.socket);
    }

    // Repeated ID after completion closes session without invoking request again.
    const beforeReplay = calls;
    const replay = await openClient(server.path);
    replay.send({ id: 42, tool: "echo", args: {} });
    NodeAssert.equal(JSON.parse(await replay.nextLine()).ok, true);
    replay.send({ id: 42, tool: "echo", args: {} });
    await waitClosed(replay.socket);
    NodeAssert.equal(calls, beforeReplay + 1);

    // Repeated ID while in-flight closes session without invoking request twice.
    const beforeInflight = calls;
    const dup = await openClient(server.path);
    dup.send(
      JSON.stringify({ id: 7, tool: "slow", args: {} }) +
        "\n" +
        JSON.stringify({ id: 7, tool: "echo", args: {} }) +
        "\n",
    );
    await waitClosed(dup.socket);
    slow.resolve();
    NodeAssert.equal(calls, beforeInflight + 1);
    NodeAssert.ok(closedCount >= badInputs.length + 2);
  },
);

NodeTest.test(
  "long root uses 0700 fallback, cleans stale socket, rejects duplicate and unsafe paths",
  async (t) => {
    const f = makeFixture(t, true);
    const server = new AgentSocket(f.root, f.validTool, () => ({
      request: async () => "pong",
      close: () => {},
    }));
    await server.start();
    NodeAssert.equal(NodePath.basename(server.path), "agent.sock");
    NodeAssert.ok(Buffer.byteLength(server.path) < 104);
    NodeAssert.equal(NodeFS.statSync(NodePath.dirname(server.path)).mode & 0o777, 0o700);
    NodeAssert.equal(NodeFS.statSync(server.path).mode & 0o777, 0o600);

    const dup = new AgentSocket(f.root, f.validTool, () => ({
      request: async () => "bad",
      close: () => {},
    }));
    await NodeAssert.rejects(() => dup.start());
    dup.close();
    NodeAssert.equal(NodeFS.existsSync(server.path), true);

    const c = await openClient(server.path);
    c.send({ id: 1, tool: "ping", args: {} });
    NodeAssert.deepEqual(JSON.parse(await c.nextLine()), { id: 1, ok: true, data: "pong" });
    c.socket.destroy();
    await waitClosed(c.socket);

    const fallbackDir = NodePath.dirname(server.path);
    server.close();
    await t.waitFor(() => NodeAssert.ok(!NodeFS.existsSync(server.path)), {
      interval: 10,
      timeout: 1500,
    });
    await t.waitFor(() => NodeAssert.ok(!NodeFS.existsSync(fallbackDir)), {
      interval: 10,
      timeout: 1500,
    });

    // Stale socket is cleaned up and replaced.
    const staleFixture = makeFixture(t);
    const stalePath = NodePath.join(staleFixture.root, "agent.sock");
    const dummy = NodeNet.createServer();
    await new Promise((resolve) => dummy.listen(stalePath, resolve));
    const saved = stalePath + ".bak";
    NodeFS.linkSync(stalePath, saved);
    await new Promise((resolve) => dummy.close(resolve));
    NodeFS.renameSync(saved, stalePath);
    const recovered = new AgentSocket(staleFixture.root, staleFixture.validTool, () => ({
      request: async () => "recovered",
      close: () => {},
    }));
    t.after(() => recovered.close());
    await recovered.start();
    const rc = await openClient(recovered.path);
    rc.send({ id: 1, tool: "ping", args: {} });
    NodeAssert.deepEqual(JSON.parse(await rc.nextLine()), { id: 1, ok: true, data: "recovered" });
    rc.socket.destroy();
    await waitClosed(rc.socket);

    // Regular file at agent.sock is rejected and preserved.
    const regFixture = makeFixture(t);
    const regFile = NodePath.join(regFixture.root, "agent.sock");
    NodeFS.writeFileSync(regFile, "keep");
    const regServer = new AgentSocket(regFixture.root, regFixture.validTool, () => ({
      request: async () => null,
      close: () => {},
    }));
    await NodeAssert.rejects(() => regServer.start());
    NodeAssert.equal(NodeFS.readFileSync(regFile, "utf8"), "keep");

    // Non-0700 root is rejected.
    const badRootFixture = makeFixture(t);
    NodeFS.chmodSync(badRootFixture.root, 0o755);
    const badRootServer = new AgentSocket(badRootFixture.root, badRootFixture.validTool, () => ({
      request: async () => null,
      close: () => {},
    }));
    await NodeAssert.rejects(() => badRootServer.start());

    // Unsafe tool permissions / symlink / relative tool rejected.
    const unsafeFixture = makeFixture(t);
    const writableTool = unsafeFixture.writeChecker("writable", "process.exit(0);", 0o777);
    await NodeAssert.rejects(() =>
      new AgentSocket(unsafeFixture.root, writableTool, () => ({
        request: async () => null,
        close: () => {},
      })).start(),
    );
    const linkTool = NodePath.join(unsafeFixture.tools, "linked-peer");
    NodeFS.symlinkSync(unsafeFixture.validTool, linkTool);
    await NodeAssert.rejects(() =>
      new AgentSocket(unsafeFixture.root, linkTool, () => ({
        request: async () => null,
        close: () => {},
      })).start(),
    );
    NodeAssert.throws(
      () =>
        new AgentSocket(unsafeFixture.root, "relative-tool", () => ({
          request: async () => null,
          close: () => {},
        })),
    );
  },
);

NodeTest.test(
  "active client limit, end/destroy/server close invalidation, and backpressure latency",
  async (t) => {
    const f = makeFixture(t);
    let connects = 0;
    let closes = 0;
    const pending = Promise.withResolvers();
    const burst = Promise.withResolvers();
    let sent = 0;
    const server = new AgentSocket(f.root, f.validTool, () => {
      connects++;
      return {
        request: async (tool) => {
          if (tool === "big") {
            if (++sent === 5) burst.resolve();
            return "y".repeat(60000);
          }
          if (tool === "hang") {
            pending.resolve();
            return new Promise(() => {});
          }
          return "ok";
        },
        close: () => {
          closes++;
        },
      };
    });
    t.after(() => server.close());
    await server.start();

    // Backpressure: pause client reads while sending large responses, then resume.
    const bpClient = await openClient(server.path);
    bpClient.socket.pause();
    for (let i = 1; i <= 12; i++) bpClient.send({ id: i, tool: "big", args: {} });
    await burst.promise;
    bpClient.socket.resume();
    const seen = new Set();
    for (let i = 1; i <= 12; i++) {
      const msg = JSON.parse(await bpClient.nextLine());
      NodeAssert.equal(msg.ok, true);
      NodeAssert.equal(msg.data.length, 60000);
      seen.add(msg.id);
    }
    NodeAssert.equal(seen.size, 12);
    bpClient.socket.destroy();
    await waitClosed(bpClient.socket);

    // end invalidates promptly even with a pending request.
    await t.waitFor(() => NodeAssert.ok(closes === 1), { interval: 10, timeout: 1500 });
    const beforeEnd = closes;
    const ending = await openClient(server.path);
    ending.send({ id: 1, tool: "hang", args: {} });
    await pending.promise;
    NodeAssert.equal(connects, 2);
    ending.socket.end();
    await waitClosed(ending.socket);
    await t.waitFor(() => NodeAssert.ok(closes === beforeEnd + 1), { interval: 10, timeout: 1500 });

    // Client cap (8 max active).
    const beforeCap = connects;
    const clients = [];
    for (let i = 0; i < 8; i++) {
      const c = await openClient(server.path);
      c.send({ id: 1, tool: "ok", args: {} });
      NodeAssert.equal(JSON.parse(await c.nextLine()).ok, true);
      clients.push(c);
    }
    NodeAssert.equal(connects - beforeCap, 8);
    const extra = NodeNet.createConnection(server.path);
    extra.on("error", () => {});
    await waitClosed(extra);
    NodeAssert.equal(connects - beforeCap, 8);

    // Server close invalidates all remaining active clients promptly.
    const closesBeforeServerStop = closes;
    server.close();
    await Promise.all(clients.map((c) => waitClosed(c.socket)));
    await t.waitFor(() => NodeAssert.ok(closes === closesBeforeServerStop + 8), {
      interval: 10,
      timeout: 1500,
    });
  },
);
