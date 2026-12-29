import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { RemoteApproval } from "../apps/sine/src/remote/listener.ts";
import {
  MacTailnet,
  buildPreflight,
  classifyEndpoint,
  disconnected,
  endpoint,
  noCertificate,
  preflightCodes,
  preflightStages,
} from "../apps/sine/src/remote/tailnet.ts";
import { openBots, handleBot } from "./macos/native/bots.mjs";
import { safeIssue } from "./macos/native/store.mjs";

const ip = "100.70.12.34";
const nic = {
  address: ip,
  netmask: "255.255.255.255",
  family: "IPv4",
  mac: "00:00:00:00:00:00",
  internal: false,
  cidr: ip + "/32",
};
const net = { utun8: [nic] };
const identity = {
  BackendState: "Running",
  Self: {
    Online: true,
    ID: "n123456",
    DNSName: "mac.demo.ts.net.",
    TailscaleIPs: [ip],
    Expired: false,
  },
  CertDomains: ["mac.demo.ts.net"],
};
const cliPath = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
const okStat = { isFile: () => true, mode: 0o100755n, dev: 1n, ino: 2n, ctimeNs: 3n };

function makeDeps(overrides = {}) {
  const calls = [];
  let statusBuffer;
  const deps = {
    calls,
    get statusBuffer() {
      return statusBuffer;
    },
    platform: () => "darwin",
    realpath: (p) => p,
    lstat: () => okStat,
    interfaces: () => net,
    run: async (command, args, timeout, signal) => {
      calls.push({ command, args, timeout, aborted: signal.aborted });
      if (command === "/usr/bin/codesign") {
        return { ok: true, out: Buffer.from("signed") };
      }
      statusBuffer = Buffer.from(JSON.stringify(identity), "utf8");
      return { ok: true, out: statusBuffer };
    },
    ...overrides,
  };
  return deps;
}

function makeApproval(network, overrides = {}) {
  let now = 1_700_000_000_000;
  const auth = {
    allowed: true,
    issue: async () => {
      throw new Error("must not issue");
    },
    revoke: async () => {},
    consume: async () => false,
    mark: async () => false,
    ...overrides.auth,
  };
  const runtime = {
    engine: { clock: () => now },
    elapsed: () => 0,
    refresh: async () => {},
  };
  return {
    auth,
    advance(ms) {
      now += ms;
    },
    approval: new RemoteApproval(runtime, auth, network),
  };
}

function makeBotClient(request) {
  const events = [];
  const c = {
    closed: false,
    waitingForHello: false,
    extra: new Set(),
    loggedThreads: new Set(),
    emit(name, payload) {
      events.push({ name, payload });
    },
    rpc: {
      supportsBots: true,
      supportsPreviews: false,
      subscribe: () => () => {},
      request: async (method, payload) => {
        if (method === "jobs.getTrackSnapshot") {
          return {
            daemon_epoch: NodeCrypto.randomUUID(),
            cursor_seq: 0,
            data: {
              loggedThreads: [],
              handoffs: [],
              routines: [],
              skills: [],
              bots: [],
              jobs: [],
              tickets: [],
              trials: [],
              blockedCount: 0,
            },
          };
        }
        return request(method, payload);
      },
    },
  };
  return { c, events };
}

NodeTest.test(
  "classifyEndpoint distinguishes login, stopped, offline, expired, IP, interface and DNS blockers",
  () => {
    const cases = [
      [{ ...identity, BackendState: "NeedsLogin" }, net, "connection", "needs_login", disconnected],
      [
        { ...identity, BackendState: "NeedsMachineAuth" },
        net,
        "connection",
        "needs_login",
        disconnected,
      ],
      [{ ...identity, BackendState: "Stopped" }, net, "connection", "client_stopped", disconnected],
      [{ ...identity, BackendState: undefined }, net, "connection", "status_invalid", disconnected],
      [null, net, "connection", "status_invalid", disconnected],
      [
        { ...identity, Self: { ...identity.Self, Expired: true } },
        net,
        "connection",
        "node_expired",
        disconnected,
      ],
      [
        { ...identity, Self: { ...identity.Self, Online: false } },
        net,
        "connection",
        "node_offline",
        disconnected,
      ],
      [
        { ...identity, Self: { ...identity.Self, TailscaleIPs: [] } },
        net,
        "connection",
        "no_ipv4",
        disconnected,
      ],
      [
        { ...identity, Self: { ...identity.Self, TailscaleIPs: ["100.70.12.34", "100.70.12.35"] } },
        net,
        "connection",
        "address_conflict",
        disconnected,
      ],
      [identity, {}, "connection", "interface_missing", disconnected],
      [identity, { utun8: [nic], utun9: [nic] }, "connection", "interface_conflict", disconnected],
      [identity, { en0: [nic] }, "connection", "interface_invalid", disconnected],
      [
        identity,
        { utun8: [{ ...nic, internal: true }] },
        "connection",
        "interface_invalid",
        disconnected,
      ],
      [
        { ...identity, Self: { ...identity.Self, DNSName: "invalid.local" } },
        net,
        "certificate",
        "dns_missing",
        noCertificate,
      ],
      [{ ...identity, CertDomains: [] }, net, "certificate", "cert_domain_missing", noCertificate],
    ];
    for (const [status, interfaces, stage, code, legacyMessage] of cases) {
      NodeAssert.deepEqual(classifyEndpoint(status, interfaces), { ok: false, stage, code });
      NodeAssert.throws(
        () => endpoint(status, interfaces),
        (err) => safeIssue(err) === legacyMessage,
      );
    }
    const ok = classifyEndpoint(identity, net);
    NodeAssert.equal(ok.ok, true);
    if (ok.ok) {
      NodeAssert.equal(ok.endpoint.name, "utun8");
      NodeAssert.equal(ok.endpoint.address, ip);
      NodeAssert.equal(ok.endpoint.dns, "mac.demo.ts.net");
    }
  },
);

NodeTest.test(
  "MacTailnet.preflight verifies client, signature and status without PATH fallback, cert or bind",
  async () => {
    const missingDeps = makeDeps({
      realpath: () => {
        const err = new Error("ENOENT");
        err.code = "ENOENT";
        throw err;
      },
    });
    const missing = await new MacTailnet(() => 1000, missingDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(missing.status, "blocked");
    NodeAssert.equal(missing.blockedStage, "client");
    NodeAssert.equal(missing.code, "client_missing");
    NodeAssert.equal(missingDeps.calls.length, 0);
    NodeAssert.deepEqual(
      missing.stages.map((s) => s.status),
      ["blocked", "unchecked", "unchecked", "unchecked"],
    );

    const symlinkDeps = makeDeps({ realpath: () => "/tmp/fake/Tailscale" });
    const symlink = await new MacTailnet(() => 1000, symlinkDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(symlink.code, "client_invalid");
    NodeAssert.equal(symlinkDeps.calls.length, 0);

    const writableDeps = makeDeps({ lstat: () => ({ ...okStat, mode: 0o100775n }) });
    const writable = await new MacTailnet(() => 1000, writableDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(writable.code, "client_invalid");
    NodeAssert.equal(writableDeps.calls.length, 0);

    const nonDarwinDeps = makeDeps({ platform: () => "linux" });
    const nonDarwin = await new MacTailnet(() => 1000, nonDarwinDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(nonDarwin.code, "unsupported_platform");
    NodeAssert.equal(nonDarwinDeps.calls.length, 0);

    const badSignDeps = makeDeps({
      run: async (command) => {
        badSignDeps.calls.push(command);
        return { ok: false, reason: "failed" };
      },
    });
    const badSign = await new MacTailnet(() => 1000, badSignDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(badSign.code, "client_signature_failed");
    NodeAssert.deepEqual(badSignDeps.calls, ["/usr/bin/codesign"]);

    const signTimeoutDeps = makeDeps({
      run: async () => ({ ok: false, reason: "timeout" }),
    });
    const signTimeout = await new MacTailnet(() => 1000, signTimeoutDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(signTimeout.code, "client_signature_timeout");

    let statCalls = 0;
    const changedDeps = makeDeps({
      lstat: () => ({ ...okStat, ino: ++statCalls === 1 ? 2n : 9n }),
    });
    const changed = await new MacTailnet(() => 1000, changedDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(changed.blockedStage, "client");
    NodeAssert.equal(changed.code, "client_changed");
    NodeAssert.equal(changedDeps.calls.length, 1);

    const statusTimeoutDeps = makeDeps({
      run: async (command) =>
        command === "/usr/bin/codesign"
          ? { ok: true, out: Buffer.alloc(0) }
          : { ok: false, reason: "timeout" },
    });
    const statusTimeout = await new MacTailnet(() => 1000, statusTimeoutDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(statusTimeout.blockedStage, "connection");
    NodeAssert.equal(statusTimeout.code, "status_timeout");
    NodeAssert.deepEqual(
      statusTimeout.stages.map((s) => s.status),
      ["passed", "blocked", "unchecked", "unchecked"],
    );

    const badJsonDeps = makeDeps({
      run: async (command) => ({
        ok: true,
        out: Buffer.from(command === "/usr/bin/codesign" ? "" : "{not-json"),
      }),
    });
    const badJson = await new MacTailnet(() => 1000, badJsonDeps).preflight(
      new AbortController().signal,
    );
    NodeAssert.equal(badJson.code, "status_invalid");

    const okDeps = makeDeps();
    const tailnet = new MacTailnet(() => 2000, okDeps);
    const ready = await tailnet.preflight(new AbortController().signal);
    NodeAssert.equal(ready.status, "pending");
    NodeAssert.equal(ready.code, "ready_to_enable");
    NodeAssert.equal(ready.blockedStage, undefined);
    NodeAssert.equal(ready.checkedAt, 2000);
    NodeAssert.deepEqual(
      ready.stages.map((s) => [s.id, s.status, s.code]),
      [
        ["client", "passed", "client_verified"],
        ["connection", "passed", "connection_verified"],
        ["certificate", "pending", "cert_pending_enable"],
        ["activation", "pending", "activation_pending_enable"],
      ],
    );
    NodeAssert.deepEqual(
      okDeps.calls.map((c) => c.command),
      ["/usr/bin/codesign", cliPath],
    );
    NodeAssert.ok(okDeps.statusBuffer.every((byte) => byte === 0));

    // Cached binary pin avoids re-running codesign on repeat preflight.
    const second = await tailnet.preflight(new AbortController().signal);
    NodeAssert.equal(second.code, "ready_to_enable");
    NodeAssert.equal(okDeps.calls.length, 3);
    NodeAssert.equal(okDeps.calls[2].command, cliPath);

    // Abort rejects rather than emitting a late success result.
    await NodeAssert.rejects(
      tailnet.preflight(AbortSignal.abort()),
      (err) => safeIssue(err) === disconnected,
    );
  },
);

NodeTest.test(
  "remote.getStatus keeps default cheap, validates inspect strictly, and blocks probes under policy",
  async () => {
    let preflights = 0;
    let inspects = 0;
    let certs = 0;
    let binds = 0;
    const network = {
      preflight: async () => {
        preflights++;
        return buildPreflight({ ok: true }, 1234);
      },
      inspect: async () => {
        inspects++;
        return endpoint(identity, net);
      },
      certificate: async () => {
        certs++;
        throw new Error("must not call certificate");
      },
      connected: () => false,
      bind: () => {
        binds++;
      },
    };
    const { approval, auth } = makeApproval(network);
    const signal = new AbortController().signal;

    const cheap = await approval.manage("getStatus", {}, signal);
    NodeAssert.deepEqual(cheap, { ok: true, enabled: false, problem: undefined });
    NodeAssert.equal(preflights, 0);
    NodeAssert.equal(inspects, 0);

    let getterReads = 0;
    const getter = Object.defineProperty({}, "inspect", {
      enumerable: true,
      get: () => {
        getterReads++;
        return true;
      },
    });
    for (const bad of [
      { inspect: false },
      { inspect: "true" },
      { inspect: 1 },
      { inspect: true, extra: true },
      { host: "0.0.0.0" },
      getter,
      Object.assign(Object.create({ extra: 1 }), { inspect: true }),
      null,
      [],
    ]) {
      NodeAssert.deepEqual(await approval.manage("getStatus", bad, signal), {
        ok: false,
        issue: "request",
      });
    }
    NodeAssert.equal(getterReads, 0);
    NodeAssert.equal(preflights, 0);

    auth.allowed = false;
    const denied = await approval.manage("getStatus", { inspect: true }, signal);
    NodeAssert.equal(denied.ok, true);
    NodeAssert.equal(denied.enabled, false);
    NodeAssert.equal(denied.preflight.code, "policy_denied");
    NodeAssert.equal(denied.preflight.blockedStage, undefined);
    NodeAssert.ok(denied.preflight.stages.every((s) => s.status === "unchecked"));
    NodeAssert.equal(preflights, 0);

    auth.allowed = true;
    const inspected = await approval.manage("getStatus", { inspect: true }, signal);
    NodeAssert.equal(inspected.ok, true);
    NodeAssert.equal(inspected.enabled, false);
    NodeAssert.equal(inspected.preflight.code, "ready_to_enable");
    NodeAssert.equal(preflights, 1);
    NodeAssert.equal(inspects, 0);
    NodeAssert.equal(certs, 0);
    NodeAssert.equal(binds, 0);

    // Fallback when a legacy network mock omits preflight().
    const legacy = makeApproval({
      inspect: async () => endpoint(identity, net),
      certificate: network.certificate,
      connected: network.connected,
      bind: network.bind,
    });
    const fallbackResult = await legacy.approval.manage("getStatus", { inspect: true }, signal);
    NodeAssert.equal(fallbackResult.preflight.code, "ready_to_enable");
  },
);

NodeTest.test(
  "concurrent preflights coalesce; single cancel preserves peer; full cancel or close aborts",
  async () => {
    let starts = 0;
    let aborts = 0;
    let gate = Promise.withResolvers();
    let activeSignal;
    const network = {
      preflight: async (signal) => {
        starts++;
        activeSignal = signal;
        signal.addEventListener("abort", () => aborts++, { once: true });
        await gate.promise;
        return buildPreflight({ ok: true }, 5555);
      },
      inspect: async () => endpoint(identity, net),
      certificate: async () => {
        throw new Error("no cert");
      },
      connected: () => false,
      bind: () => {},
    };
    const { approval } = makeApproval(network);

    const a = new AbortController();
    const b = new AbortController();
    const pa = approval.manage("getStatus", { inspect: true }, a.signal);
    const pb = approval.manage("getStatus", { inspect: true }, b.signal);
    NodeAssert.equal(starts, 1);

    a.abort();
    NodeAssert.deepEqual(await pa, { ok: false, issue: "request" });
    NodeAssert.equal(activeSignal.aborted, false);

    gate.resolve();
    const rb = await pb;
    NodeAssert.equal(rb.ok, true);
    NodeAssert.equal(rb.preflight.code, "ready_to_enable");
    NodeAssert.equal(aborts, 0);

    // When all waiters cancel, underlying preflight aborts.
    gate = Promise.withResolvers();
    const c = new AbortController();
    const d = new AbortController();
    const pc = approval.manage("getStatus", { inspect: true }, c.signal);
    const pd = approval.manage("getStatus", { inspect: true }, d.signal);
    NodeAssert.equal(starts, 2);
    c.abort();
    NodeAssert.equal(activeSignal.aborted, false);
    d.abort();
    NodeAssert.equal(activeSignal.aborted, true);
    NodeAssert.deepEqual(await pc, { ok: false, issue: "request" });
    NodeAssert.deepEqual(await pd, { ok: false, issue: "request" });
    gate.resolve();

    // close() aborts in-flight preflight and rejects late completion.
    gate = Promise.withResolvers();
    const e = new AbortController();
    const pe = approval.manage("getStatus", { inspect: true }, e.signal);
    NodeAssert.equal(starts, 3);
    approval.close();
    NodeAssert.equal(activeSignal.aborted, true);
    gate.resolve();
    NodeAssert.deepEqual(await pe, { ok: false, issue: "request" });
  },
);

NodeTest.test(
  "desktop bots bridge forwards inspect:true, localizes fixed codes and rejects malformed preflight",
  async () => {
    const sent = [];
    let reply;
    const { c, events } = makeBotClient(async (method, payload) => {
      sent.push({ method, payload });
      return reply;
    });
    await openBots(c);

    reply = { ok: true, enabled: false };
    const cheapId = NodeCrypto.randomUUID();
    await handleBot(c, { method: "remote.getStatus", requestId: cheapId });
    NodeAssert.deepEqual(sent.at(-1), { method: "remote.getStatus", payload: {} });
    const cheapEvent = events.find((e) => e.payload.requestId === cheapId).payload;
    NodeAssert.equal(cheapEvent.issue, undefined);
    NodeAssert.equal(cheapEvent.remote.preflight, undefined);

    reply = {
      ok: true,
      enabled: false,
      preflight: buildPreflight({ ok: false, stage: "connection", code: "no_ipv4" }, 9000),
    };
    const inspectId = NodeCrypto.randomUUID();
    await handleBot(c, { method: "remote.getStatus", inspect: true, requestId: inspectId });
    NodeAssert.deepEqual(sent.at(-1), { method: "remote.getStatus", payload: { inspect: true } });
    const inspectEvent = events.find((e) => e.payload.requestId === inspectId).payload;
    NodeAssert.equal(inspectEvent.issue, undefined);
    NodeAssert.equal(inspectEvent.remote.preflight.code, "no_ipv4");
    NodeAssert.equal(inspectEvent.remote.preflight.blockedLabel, "连接与私网接口");
    NodeAssert.equal(inspectEvent.remote.preflight.stages[0].statusLabel, "已通过");
    NodeAssert.equal(inspectEvent.remote.preflight.stages[1].statusLabel, "阻断");
    NodeAssert.equal(inspectEvent.remote.preflight.stages[2].statusLabel, "未检查");
    NodeAssert.equal(inspectEvent.remote.preflight.stages[3].statusLabel, "未检查");

    // Reject invalid inspect argument before calling daemon.
    const countBefore = sent.length;
    for (const bad of [
      { method: "remote.getStatus", inspect: false },
      { method: "remote.getStatus", inspect: true, extra: 1 },
    ]) {
      const id = NodeCrypto.randomUUID();
      await handleBot(c, { ...bad, requestId: id });
      NodeAssert.ok(events.find((e) => e.payload.requestId === id).payload.issue);
    }
    NodeAssert.equal(sent.length, countBefore);

    // Reject malformed or inconsistent preflight responses from daemon.
    for (const badReply of [
      { ok: true, enabled: false },
      {
        ok: true,
        enabled: false,
        preflight: {
          ...buildPreflight({ ok: true }, 9000),
          blockedStage: "client",
        },
      },
      {
        ok: true,
        enabled: false,
        preflight: {
          ...buildPreflight({ ok: false, stage: "client", code: "client_missing" }, 9000),
          stages: buildPreflight({ ok: true }, 9000).stages,
        },
      },
      {
        ok: true,
        enabled: false,
        preflight: {
          ...buildPreflight({ ok: true }, 9000),
          code: "arbitrary_secret_text",
        },
      },
    ]) {
      reply = badReply;
      const id = NodeCrypto.randomUUID();
      await handleBot(c, { method: "remote.getStatus", inspect: true, requestId: id });
      const payload = events.find((e) => e.payload.requestId === id).payload;
      NodeAssert.ok(payload.issue);
      NodeAssert.equal(payload.remote, undefined);
    }

    // Never forward arbitrary text placed on a preflight object.
    reply = {
      ok: true,
      enabled: false,
      preflight: {
        ...buildPreflight({ ok: false, stage: "client", code: "client_missing" }, 9000),
        detail: "LEAKED_PATH /Users/secret",
      },
    };
    const safeId = NodeCrypto.randomUUID();
    await handleBot(c, { method: "remote.getStatus", inspect: true, requestId: safeId });
    const safePayload = events.find((e) => e.payload.requestId === safeId).payload;
    NodeAssert.ok(!JSON.stringify(safePayload).includes("LEAKED_PATH"));
    NodeAssert.match(safePayload.remote.preflight.detail, /\/Applications\/Tailscale\.app/u);
  },
);

NodeTest.test(
  "contract schema, desktop bridge and Swift UI stay aligned on all preflight codes and read-only rules",
  () => {
    const contractsSource = NodeFS.readFileSync(
      NodePath.join("packages", "contracts", "src", "sineBot.ts"),
      "utf8",
    );
    const botsSource = NodeFS.readFileSync(
      NodePath.join("divano", "macos", "native", "bots.mjs"),
      "utf8",
    );
    const swiftSource = NodeFS.readFileSync(
      NodePath.join("divano", "macos", "RemoteApproval.swift"),
      "utf8",
    );
    NodeAssert.ok(contractsSource.includes("preflight: Schema.optional(remotePreflight)"));
    for (const stage of preflightStages) {
      NodeAssert.ok(contractsSource.includes(`"${stage}"`), `sineBot.ts missing stage ${stage}`);
      NodeAssert.ok(botsSource.includes(`"${stage}"`), `bots.mjs missing stage ${stage}`);
      NodeAssert.ok(swiftSource.includes(`"${stage}"`), `Swift missing stage ${stage}`);
    }
    for (const code of preflightCodes) {
      NodeAssert.ok(contractsSource.includes(`"${code}"`), `sineBot.ts missing code ${code}`);
      NodeAssert.ok(botsSource.includes(`"${code}"`), `bots.mjs missing code ${code}`);
      NodeAssert.ok(swiftSource.includes(`"${code}"`), `Swift missing code ${code}`);
    }
    // Opening Settings / .task must only send .status / .devices, never .inspect.
    const taskBlock = swiftSource.slice(
      swiftSource.indexOf(".task(id:"),
      swiftSource.indexOf(".onChange(of:expanded)"),
    );
    NodeAssert.ok(!taskBlock.includes(".inspect"));
    NodeAssert.ok(swiftSource.includes("remote.cancelInspect()"));
    NodeAssert.ok(swiftSource.includes("https://tailscale.com/download/mac"));
    NodeAssert.ok(swiftSource.includes("检查环境"));
    NodeAssert.ok(swiftSource.includes("复查"));
    NodeAssert.ok(swiftSource.includes("待开启验证"));
    NodeAssert.ok(swiftSource.includes("未检查"));
    NodeAssert.ok(swiftSource.includes("证书透明度"));
  },
);
