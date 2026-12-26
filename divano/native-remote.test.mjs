import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import { unsafeLaunchCases, unsafeSettingCases, verifyTailnetHelper } from "./verify-tailnet.mjs";
import * as NodeFS from "node:fs";
import { native, project } from "./bot-fixture.mjs";
import { botFor } from "../apps/sine/src/bot/domain.ts";
import { loopback, privatePort } from "../apps/sine/src/remote/listener.ts";
import {
  rig,
  grants,
  ip,
  nic,
  net,
  identity,
  peer,
  nonce,
  temporaryPem,
  cert,
} from "./remote-fixture.mjs";
import { approvedRecipes } from "../apps/sine/src/bot/reflection.ts";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { nativeHelper } from "../apps/sine/src/bot/nativeHelper.ts";
import { mobileText } from "../apps/sine/src/remote/projection.ts";
import { RemoteSessions } from "../apps/sine/src/remote/sessions.ts";
import { guardNetwork } from "./macos/native/networkPolicy.mjs";
import { safeIssue } from "./macos/native/store.mjs";
import {
  certificateMaterial,
  endpoint,
  isTailAddress,
  noCertificate,
  stillBound,
} from "../apps/sine/src/remote/tailnet.ts";

NodeTest.test(
  "network guard rejects hidden LAN, wildcard or conflicting inputs before defaults",
  () => {
    for (const [args, env] of unsafeLaunchCases) {
      NodeAssert.throws(
        () => guardNetwork(args, env),
        (e) => safeIssue(e).includes("网络"),
      );
    }
    for (const cfg of unsafeSettingCases) {
      NodeAssert.throws(
        () => guardNetwork([], {}, cfg),
        (e) => safeIssue(e).includes("网络"),
      );
    }
    guardNetwork([], { HOST: "0:0:0:0:0:0:0:1" });
    guardNetwork(
      ["--host", "127.0.0.1"],
      { T3CODE_LAN: "false", HOST: "[::1]:443" },
      { host: "127.0.0.1", profiles: [{ host: "other" }] },
    );
  },
);
NodeTest.test("only one exact, active Tailscale address on the same Darwin utun can bind", () => {
  for (const value of ["100.64.0.0", "100.127.255.255", ip])
    NodeAssert.equal(isTailAddress(value), true);
  for (const value of [
    "0.0.0.0",
    "::",
    "::ffff:100.70.2.3",
    "100.064.0.0",
    "100.63.1.1",
    "100.128.0.0",
    "100.70.1.2x",
    "192.168.1.1",
  ])
    NodeAssert.equal(isTailAddress(value), false);
  const bound = endpoint(identity, net);
  NodeAssert.equal(bound.address, ip);
  NodeAssert.equal(bound.name, "utun8");
  NodeAssert.equal(bound.dns, "mac.demo.ts.net");
  for (const bad of [
    {},
    { en0: [nic] },
    { utun: [nic] },
    { utun8: [{ ...nic, internal: true }] },
    { utun8: [{ ...nic, address: "0.0.0.0" }] },
    { utun8: [nic], en0: [nic] },
    { utun8: [nic], utun9: [nic] },
  ]) {
    NodeAssert.throws(() => endpoint(identity, bad));
    NodeAssert.equal(stillBound(bound, bad), false);
  }
  NodeAssert.equal(stillBound(bound, { utun9: [nic] }), false);
  for (const bad of [
    { BackendState: "Stopped" },
    { Self: { ...identity.Self, Online: false } },
    { Self: { ...identity.Self, TailscaleIPs: ["100.67.0.1"] } },
    { CertDomains: [] },
    { Self: { ...identity.Self, DNSName: "wrong.net." } },
  ]) {
    NodeAssert.throws(() => endpoint({ ...identity, ...bad }, net));
  }
});

NodeTest.test(
  "TLS identity, key, DNS and validity checked before listening, including private buffer erasure",
  () => {
    const leaf = new NodeCrypto.X509Certificate(cert);
    const now = leaf.validFromDate.getTime() + 1000;
    const host = endpoint(identity, net);
    const correct = temporaryPem();
    const parsed = certificateMaterial(correct, host, now);
    NodeAssert.deepEqual(parsed.cert, cert);
    NodeAssert.equal(parsed.expiresAt, leaf.validToDate.getTime());
    parsed.key.fill(0);
    NodeAssert.ok(correct.every((b) => b === 0));
    const other = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const wrong = Buffer.concat([
      cert,
      Buffer.from(other.export({ format: "pem", type: "pkcs8" })),
    ]);
    for (const [pem, bound, time] of [
      [wrong, host, now],
      [temporaryPem(), { ...host, dns: "other.demo.ts.net" }, now],
      [temporaryPem(), host, now - 1001],
      [temporaryPem(), host, parsed.expiresAt - 120000],
      [Buffer.from("malformed"), host, now],
      [Buffer.from(cert), host, now],
    ]) {
      NodeAssert.throws(
        () => certificateMaterial(pem, bound, time),
        (e) => safeIssue(e) === noCertificate,
      );
      NodeAssert.ok(pem.every((b) => b === 0));
    }
  },
);

NodeTest.test(
  "local administration rejects remote addresses, host aliases and forwarded requests",
  () => {
    const request = {
      socket: { localAddress: "127.0.0.1", remoteAddress: "127.0.0.1", localPort: 6214 },
      headers: { host: "127.0.0.1:6214" },
    };
    NodeAssert.ok(loopback(request));
    for (const socket of [
      { localAddress: "::1" },
      { remoteAddress: ip },
      { localAddress: "0.0.0.0" },
    ])
      NodeAssert.equal(loopback({ ...request, socket: { ...request.socket, ...socket } }), false);
    for (const headers of [
      { host: "localhost:6214" },
      { origin: "https://mac.demo.ts.net" },
      { "x-forwarded-for": "127.0.0.1" },
      { forwarded: "by=127.0.0.1" },
    ])
      NodeAssert.equal(
        loopback({ ...request, headers: { ...request.headers, ...headers } }),
        false,
      );
  },
);

NodeTest.test(
  "pair rotation, shutdown during exchange and expiry fence pending credential operations",
  async () => {
    const f = { now: 1700000000000 };
    const auth = grants(f),
      sessions = new RemoteSessions(auth, () => f.now);
    const a = await sessions.pair();
    const b = await sessions.pair();
    await NodeAssert.rejects(sessions.exchange(a.code, peer, ""));
    f.now = b.expiresAt - 1;
    const token = await sessions.exchange(b.code, peer, "iPhone");
    await NodeAssert.rejects(sessions.authenticate("Bearer " + token.token, nonce(f.now), ip));
    const other = await sessions.pair();
    const pending = sessions.exchange(other.code, peer, "iPad");
    sessions.close();
    await NodeAssert.rejects(pending);
    await NodeAssert.rejects(sessions.authenticate("Bearer " + token.token, nonce(f.now), peer));
    NodeAssert.deepEqual(sessions.devicesView(), []);
  },
);

NodeTest.test(
  "listener is off by default, rejects overrides and refuses unpinned sockets",
  async (t) => {
    const r = rig(t);
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
    for (const p of [
      {},
      { enable: false },
      { enable: true, host: "0.0.0.0" },
      { enable: true, lan: true },
    ])
      NodeAssert.equal((await r.manage("createPairSession", p)).ok, false);
    NodeAssert.equal(r.bindings.length, 0);
    r.pin = false;
    NodeAssert.equal((await r.manage("createPairSession", { enable: true })).ok, false);
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
    NodeAssert.equal(r.server.listening, false);
  },
);

NodeTest.test(
  "local-only policy blocks activation before probing the tunnel or requesting TLS",
  async (t) => {
    const r = rig(t);
    r.auth.allowed = false;
    let probes = 0;
    r.onInspect = () => probes++;
    NodeAssert.deepEqual(await r.manage("createPairSession", { enable: true }), {
      ok: false,
      issue: "policy",
    });
    NodeAssert.equal(probes, 0);
    NodeAssert.equal(r.bindings.length, 0);
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
  },
);

NodeTest.test(
  "abandoned enable and rotation cannot publish a listener or leave a usable code",
  async (t) => {
    const r = rig(t);
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    r.onInspect = () => {
      started.resolve();
      return resume.promise;
    };
    const opening = new AbortController();
    const pending = r.manage("createPairSession", { enable: true }, opening.signal);
    await started.promise;
    opening.abort();
    resume.resolve();
    NodeAssert.equal((await pending).ok, false);
    NodeAssert.equal(r.bindings.length, 0);
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
    delete r.onInspect;
    const p = await r.enable();
    const issue = r.auth.issue;
    const exposed = Promise.withResolvers();
    const hold = Promise.withResolvers();
    r.auth.issue = async () => {
      const q = await issue();
      exposed.resolve(q);
      await hold.promise;
      return q;
    };
    const rotation = new AbortController();
    const rotating = r.manage("createPairSession", {}, rotation.signal);
    const q = await exposed.promise;
    rotation.abort();
    hold.resolve();
    NodeAssert.equal((await rotating).ok, false);
    for (const { code } of [p, q])
      NodeAssert.equal((await r.call("pair/exchange", { code })).status, 401);
    NodeAssert.equal((await r.manage("getStatus")).pairExpiresAt, undefined);
  },
);

NodeTest.test(
  "HTTPS one-time code lasts exactly 120 seconds and cannot be spent twice",
  async (t) => {
    const r = rig(t);
    const p = await r.enable();
    NodeAssert.equal(p.expiresAt, r.f.now + 120000);
    const spend = () => r.call("pair/exchange", { code: p.code });
    await r.advance(119999);
    const results = await Promise.all([spend(), spend()]);
    NodeAssert.deepEqual(results.map((o) => o.status).sort(), [200, 401]);
    NodeAssert.equal((await spend()).status, 401);
    const q = (await r.manage("createPairSession")).pair;
    await r.advance(q.expiresAt - r.f.now);
    NodeAssert.equal((await r.call("pair/exchange", { code: q.code })).status, 401);
  },
);

function privateHeaders(res) {
  const h = res.headers;
  NodeAssert.equal(h["cache-control"], "no-store");
  NodeAssert.equal(h["x-frame-options"], "DENY");
  NodeAssert.equal(h["x-content-type-options"], "nosniff");
  NodeAssert.equal(h["access-control-allow-origin"], undefined);
  NodeAssert.match(h["content-security-policy"], /default-src 'none'; script-src 'self'/u);
  NodeAssert.doesNotMatch(h["content-security-policy"], /unsafe-|https?:|data:/u);
}
NodeTest.test(
  "private HTTP rejects missing, repeated, stale and revoked credentials or shadow routes",
  async (t) => {
    const r = rig(t);
    const info = await r.pair();
    const get = (headers) => r.call("inbox", null, { headers });
    const n = nonce(r.f.now);
    const a = await Promise.all([get({ "x-sine-nonce": n }), get({ "x-sine-nonce": n })]);
    NodeAssert.deepEqual(a.map((x) => x.status).sort(), [200, 401]);
    for (const headers of [
      { "x-sine-nonce": n.replace(String(r.f.now), String(r.f.now + 1)) },
      { "x-sine-nonce": nonce(r.f.now - 30000) },
      { "x-sine-nonce": nonce(r.f.now + 5001) },
      { "x-sine-nonce": "" },
      { "x-sine-nonce": [nonce(r.f.now), nonce(r.f.now)] },
      { authorization: "Bearer fake" },
      { authorization: "" },
      { origin: "https://attacker.invalid" },
      { host: "localhost" },
      { "x-forwarded-for": ip },
    ]) {
      const result = await get(headers);
      NodeAssert.ok([401, 403].includes(result.status));
      privateHeaders(result);
    }
    for (const path of [
      "/ws",
      "/api/auth/browser-session",
      "/debug",
      "/pair",
      "/../ws",
      "pair",
      "devices",
      "remote.revokeDevice",
      "remote.getStatus",
      "remote.createPairSession",
      "remote.listDevices",
      "bots.update",
      "inbox?token=fake",
      "events?token=fake",
      "jobs/anything/verify",
    ]) {
      const response = await r.call(path, {});
      NodeAssert.equal(response.status, 403, path);
      privateHeaders(response);
    }
    await r.advance(info.expiresAt - r.f.now);
    NodeAssert.equal((await r.call("inbox")).status, 401);
    NodeAssert.deepEqual((await r.manage("listDevices")).devices, []);
  },
);
NodeTest.test(
  "revocation terminates live HTTPS streams within one second, isolates devices and fences stale writes",
  { timeout: 6000 },
  async (t) => {
    const r = rig(t);
    await r.pair();
    const first = r.token;
    const d = (await r.manage("listDevices")).devices[0];
    NodeAssert.deepEqual(Object.keys(d).sort(), ["createdAt", "expiresAt", "id", "name"]);
    const stream = await r.stream();
    privateHeaders(stream);
    await stream.next();
    await r.pair((await r.manage("createPairSession")).pair);
    const second = r.token;
    r.token = first;
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers();
    r.refresh = async () => {
      entered.resolve();
      await resume.promise;
    };
    const writing = r.call("jobs", r.f.input);
    await entered.promise;
    await t.test("revoke to client TLS close", { timeout: 1000 }, async () => {
      const after = await r.manage("revokeDevice", { deviceId: d.id });
      NodeAssert.equal(after.devices.length, 1);
      await stream.closed;
      // Keep refresh blocked: revocation itself must settle the in-flight client.
      NodeAssert.equal((await writing).status, 401);
    });
    resume.resolve();
    NodeAssert.equal(r.f.engine().snapshot().jobs.length, 0);
    NodeAssert.equal((await r.call("inbox")).status, 401);
    r.token = second;
    NodeAssert.equal((await r.call("inbox")).status, 200);
    const off = await r.manage("revokeDevice", { all: true });
    NodeAssert.equal(off.enabled, false);
    NodeAssert.equal(r.server.listening, false);
    await r.enable();
    NodeAssert.equal((await r.call("inbox")).status, 401);
  },
);
for (const [change, apply] of [
  ["address loss", (r) => (r.interfaces = {})],
  [
    "node identity change at an unchanged IP",
    (r) => {
      r.identity = { ...identity, Self: { ...identity.Self, ID: "n987" } };
      r.f.now += 1001;
      r.elapsed += 1001;
    },
  ],
  [
    "wake with stale health data",
    (r) => {
      r.f.now += 4001;
    },
  ],
  ["interface change", (r) => (r.interfaces = { utun3: [nic] })],
  [
    "Tailscale stopped with interface intact",
    (r) => {
      r.identity = { ...identity, BackendState: "Stopped" };
      r.f.now += 1001;
      r.elapsed += 1001;
    },
  ],
])
  NodeTest.test(
    "health monitor closes listener and live stream with no fallback on " + change,
    { timeout: 4500 },
    async (t) => {
      const r = rig(t);
      await r.pair();
      const stream = await r.stream();
      await stream.next();
      apply(r);
      await stream.closed;
      NodeAssert.equal(r.server.listening, false);
      NodeAssert.equal((await r.manage("getStatus")).enabled, false);
      NodeAssert.deepEqual(r.bindings, [[ip, privatePort]]);
    },
  );
const choose = (r, ticket, decision = "approve", extra = {}) =>
  r.call("approvals/" + ticket.id + "/decide", { decision, revision: ticket.revision, ...extra });
NodeTest.test(
  "mobile dispatch and decision share the real pending ledger, desktop snapshot and event cursor",
  { timeout: 5000 },
  async (t) => {
    const r = rig(t),
      { f } = r,
      e = f.engine();
    await r.pair();
    const initial = (await r.call("inbox")).body;
    NodeAssert.equal(initial.bots[0].id, f.botId);
    for (const key of [
      "autonomy_tier",
      "SOUL.md",
      "memory",
      "routine",
      "evo",
      "script",
      "depth",
      "workspace_mode",
    ]) {
      NodeAssert.equal((await r.call("jobs", { ...f.input, [key]: true })).status, 400);
    }
    for (const prompt of [
      "请修改 MEMORY.md",
      "SOUL.md",
      "请写入 rules.json",
      "提交 /Users/sample/private",
      "print $HOST_TOKEN",
    ]) {
      NodeAssert.equal((await r.call("jobs", { ...f.input, prompt })).status, 409);
    }
    const res = await r.call("jobs", f.input);
    NodeAssert.equal(res.status, 200);
    NodeAssert.equal(res.body.outcome, "needs_approval");
    privateHeaders(res);
    const id = res.body.jobId;
    NodeAssert.equal((await r.call("jobs", f.input)).body.jobId, id);
    NodeAssert.equal(f.job(id).trigger_source, "mobile_pwa");
    NodeAssert.equal(f.job(id).depth, 0);
    NodeAssert.equal(f.job(id).status, "needs_approval");
    NodeAssert.equal(f.sent.length, 0);
    const before = (await r.call("inbox")).body;
    const ticket = before.tickets[0];
    NodeAssert.equal(ticket.risk, "L3");
    NodeAssert.equal(ticket.id, f.ticket().id);
    NodeAssert.equal(ticket.detail, f.input.prompt);
    NodeAssert.ok(!JSON.stringify(before).includes(f.ticket().token));
    NodeAssert.equal((await choose(r, ticket, "approve", { token: f.ticket().token })).status, 400);
    NodeAssert.equal((await choose(r, { ...ticket, revision: "invalid" })).status, 409);
    const stream = await r.stream(initial);
    const catchUp = await stream.next();
    NodeAssert.equal(catchUp.cursor_seq, before.cursor_seq);
    NodeAssert.deepEqual(
      catchUp.events,
      Array.from({ length: before.cursor_seq - initial.cursor_seq }, (_, i) => ({
        seq: initial.cursor_seq + i + 1,
      })),
    );
    const result = await choose(r, ticket);
    privateHeaders(result);
    NodeAssert.equal(result.status, 200);
    NodeAssert.equal(result.body.outcome, "approved");
    await Promise.all(e.active.values());
    const first = await stream.next();
    NodeAssert.equal(first.events[0].seq, before.cursor_seq + 1);
    const row = e.s.get(
      "SELECT status,decided_via FROM approval_tickets WHERE ticket_id=?",
      ticket.id,
    );
    NodeAssert.equal(row.status, "approved");
    NodeAssert.equal(row.decided_via, "mobile_pwa");
    NodeAssert.equal(f.action(id).status, "confirmed_success");
    NodeAssert.equal(f.sent.length, 1);
    NodeAssert.equal((await choose(r, ticket)).status, 409);
    const current = (await r.call("inbox")).body;
    NodeAssert.equal(current.tickets.length, 0);
    NodeAssert.equal(current.jobs[0].status, "completed");
    NodeAssert.equal(current.cursor_seq, e.trackSnapshot().cursor_seq);
    NodeAssert.equal(current.daemon_epoch, e.trackSnapshot().daemon_epoch);
    NodeAssert.equal(e.snapshot().tickets.length, 0);
    NodeAssert.equal(e.s.get("PRAGMA user_version").user_version, 3);
    stream.close();
    const expired = await r.stream({ ...before, daemon_epoch: NodeCrypto.randomUUID() });
    NodeAssert.equal((await expired.next()).resync_required, true);
    expired.close();
    const old = e.s.cursor();
    e.s.tx(() => {
      for (let i = 0; i < 1025; i++) e.s.event("job", id, "test", f.now);
    });
    const missed = await r.stream(old);
    const reset = await missed.next();
    NodeAssert.equal(reset.resync_required, true);
    NodeAssert.deepEqual(reset.events, []);
    NodeAssert.equal(reset.cursor_seq, e.s.cursor().cursor_seq);
    missed.close();
  },
);
NodeTest.test(
  "desktop and mobile concurrent decisions have one winner, one durable action and no ghost",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    const id = r.f.run();
    await r.pair();
    const ticket = (await r.call("inbox")).body.tickets[0];
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers();
    r.refresh = async () => {
      entered.resolve();
      await resume.promise;
    };
    const request = choose(r, ticket);
    await entered.promise;
    e.decide(r.f.approval());
    resume.resolve();
    NodeAssert.equal((await request).status, 409);
    await Promise.all(e.active.values());
    NodeAssert.equal(r.f.sent.length, 1);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM action_executions WHERE job_id=?", id).n, 1);
    NodeAssert.equal(
      e.s.get("SELECT decided_via FROM approval_tickets WHERE ticket_id=?", ticket.id).decided_via,
      "desktop",
    );
    NodeAssert.deepEqual((await r.call("inbox")).body.tickets, []);
  },
);

NodeTest.test(
  "sensitive cards, local-only changes and raw failures never cross the TLS surface",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    const id = r.f.run();
    await r.pair();
    const ticket = (await r.call("inbox")).body.tickets[0];
    const raw = r.f.ticket().token;
    for (const hidden of [
      "/Users/secret/private.key",
      "/private/tmp/home",
      "./notes/today.md",
      "project/notes.md",
      "docs/.draft/card",
      "docs/../app",
      "目录／.private／内部",
      "assets/%2econfig",
      "a/b/.ssh/id_ed25519",
      "diff --git a/src/a.js b/src/a.js",
      "核对 .env.local",
      "~/Documents/host",
      "C:\\Users\\secret",
      "Error: internal stack",
      "$HOME",
      "DEMO_KEY=x",
      "HOST_ENV: private",
      '{"HOME":"private"}',
      "Bearer demo",
      "https://example.invalid",
      "SOUL.md",
      "rules.json",
    ]) {
      e.s.run("UPDATE job_runs SET input_prompt=? WHERE job_id=?", hidden, id);
      const copy = await r.call("inbox");
      NodeAssert.equal(copy.status, 200);
      NodeAssert.equal(copy.body.tickets[0].revision, null, hidden);
      for (const value of [
        hidden,
        raw,
        r.token,
        "action_executions",
        "decision_token",
        "account_stamp",
        "workspace_path",
      ])
        NodeAssert.ok(!JSON.stringify(copy.body).includes(value));
    }
    NodeAssert.equal((await choose(r, ticket)).status, 409);
    e.s.run("UPDATE job_runs SET input_prompt=? WHERE job_id=?", r.f.input.prompt, id);
    for (const kind of ["memory.append", "routine.prompt", "handoff_escalation", "unknown"]) {
      e.s.run("UPDATE approval_tickets SET action_kind=? WHERE ticket_id=?", kind, ticket.id);
      NodeAssert.equal((await r.call("inbox")).body.tickets[0].revision, null);
      NodeAssert.equal((await choose(r, ticket)).status, 409);
    }
    r.refresh = async () => {
      throw new Error("STACK /private/tmp forbidden " + r.token);
    };
    const bad = await r.call("jobs", r.f.input);
    privateHeaders(bad);
    NodeAssert.equal(bad.status, 409);
    NodeAssert.doesNotMatch(JSON.stringify(bad.body), /STACK|private|forbidden/u);
    NodeAssert.ok(!JSON.stringify(bad.body).includes(r.token));
    NodeAssert.equal(r.f.sent.length, 0);
  },
);

NodeTest.test(
  "mobile shows unknown outcomes as read-only and refuses a foreign preview or stale decision",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    const id = r.f.run();
    await r.pair();
    const view = (await r.call("inbox")).body.tickets[0];
    await r.pair((await r.manage("createPairSession")).pair);
    NodeAssert.equal((await choose(r, view)).status, 409);
    const refreshed = (await r.call("inbox")).body.tickets[0];
    r.f.receipt = undefined;
    NodeAssert.equal((await choose(r, refreshed)).status, 200);
    await Promise.all(e.active.values());
    const current = (await r.call("inbox")).body;
    NodeAssert.equal(current.jobs[0].status, "needs_verification");
    NodeAssert.equal(current.tickets.length, 0);
    NodeAssert.equal((await r.call("jobs/" + id + "/retry", {})).status, 403);
    NodeAssert.equal(r.f.sent.length, 1);
    const second = e.dispatch({ ...r.f.input, key: NodeCrypto.randomUUID() });
    const currentTicket = (await r.call("inbox")).body.tickets[0];
    e.s.run("UPDATE approval_tickets SET expires_at=? WHERE job_id=?", r.f.now, second);
    NodeAssert.equal((await choose(r, currentTicket)).status, 409);
    NodeAssert.equal(r.f.sent.length, 1);
  },
);

NodeTest.test(
  "muted bots are not dispatch targets and never regain a live decision on a stale snapshot",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    r.f.run();
    await r.pair();
    const card = (await r.call("inbox")).body.tickets[0];
    e.setStatus({ botId: r.f.botId, generation: 1, status: "paused" });
    const muted = (await r.call("inbox")).body;
    NodeAssert.deepEqual(muted.bots, []);
    NodeAssert.equal(muted.tickets[0].revision, null);
    NodeAssert.equal((await choose(r, card)).status, 409);
    NodeAssert.equal(
      (await r.call("jobs", { ...r.f.input, key: NodeCrypto.randomUUID() })).status,
      409,
    );
    e.setStatus({ botId: r.f.botId, generation: 1, status: "active" });
    NodeAssert.equal((await r.call("inbox")).body.bots.length, 1);
    e.s.run("UPDATE bots SET auth_generation=auth_generation+1 WHERE bot_id=?", r.f.botId);
    NodeAssert.deepEqual((await r.call("inbox")).body.tickets, []);
    NodeAssert.equal((await choose(r, card)).status, 409);
    NodeAssert.equal(r.f.sent.length, 0);
  },
);
NodeTest.test(
  "static PWA has a closed network-only allowlist, CSP and no offline secret cache",
  async (t) => {
    const r = rig(t);
    await r.enable();
    for (const path of [
      "/",
      "/app.js",
      "/app.css",
      "/worker.js",
      "/manifest.webmanifest",
      "/sine.svg",
    ]) {
      const page = await r.call(path);
      NodeAssert.equal(page.status, 200);
      privateHeaders(page);
      NodeAssert.doesNotMatch(
        page.body,
        /localStorage|sessionStorage|indexedDB|cache[s]\.|innerHTML|http[s]:\/\/(?!www\.w3\.org)/u,
      );
    }
    for (const path of [
      "/index.html",
      "/admin",
      "/ws",
      "/app.js?x",
      "/../../server",
      "/api/auth",
      "/remote-approval/v1",
      "/events",
      "/favicon.ico",
    ]) {
      const rejected = await r.call(path);
      NodeAssert.equal(rejected.status, 403, path);
      privateHeaders(rejected);
    }
    for (const path of [
      "inbox",
      "events",
      "jobs",
      "approvals/" + NodeCrypto.randomUUID() + "/decide",
    ]) {
      const rejected = await r.call(path, ["inbox", "events"].includes(path) ? null : {});
      NodeAssert.equal(rejected.status, 401);
      privateHeaders(rejected);
    }
  },
);

NodeTest.test(
  "a real L2 experience diff is fully reviewed once and cannot be edited by mobile",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    const trial = startTrial(e, {
      botId: r.f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      once: true,
      draft: "- 提交报告\n- 提交报告\n- 核查时间",
      material: "- 已核对发布范围和回退步骤\n- 已核对回退步骤",
      checks: ["发布范围", "回退步骤"],
    });
    const id = e.s.get("SELECT root_job_id id FROM harness_trials WHERE trial_id=?", trial).id;
    await e.active.get(id);
    const desktop = r.f.ticket();
    NodeAssert.equal(desktop.kind, "experience.append");
    await r.pair();
    const card = (await r.call("inbox")).body.tickets[0];
    NodeAssert.equal(card.risk, "L2");
    NodeAssert.equal(card.detail, desktop.prompt);
    NodeAssert.ok(card.revision);
    NodeAssert.equal((await choose(r, card, "approve", { diff: "extra" })).status, 400);
    NodeAssert.equal((await choose(r, card)).status, 200);
    await e.active.get(id);
    NodeAssert.equal(r.f.job(id).status, "completed");
    NodeAssert.equal((await choose(r, card)).status, 409);
    NodeAssert.equal(
      e.s.get("SELECT count(*) n FROM action_executions WHERE ticket_id=?", card.id).n,
      1,
    );
    NodeAssert.equal(r.f.sent.length, 0);
  },
);

NodeTest.test(
  "mobile reports committed revocation after account, checkpoint or trial evidence changes",
  async (t) => {
    const r = rig(t),
      { f } = r,
      e = f.engine();
    await r.pair();
    for (const reason of ["account", "checkpoint", "evidence", "skill"]) {
      const prev = f.binding;
      let id;
      if (reason === "evidence" || reason === "skill") {
        const trialId = startTrial(e, {
          botId: f.botId,
          generation: 1,
          key: NodeCrypto.randomUUID(),
          once: true,
          draft: "- 复核\n- 复核",
          target: reason === "skill" ? "skills/*.md" : "EXPERIENCE.md",
        });
        id = e.s.get("SELECT root_job_id id FROM harness_trials WHERE trial_id=?", trialId).id;
        await e.active.get(id);
      } else {
        id = e.dispatch({ ...f.input, key: NodeCrypto.randomUUID() });
      }
      const card = (await r.call("inbox")).body.tickets.find((t) => t.jobId === id);
      NodeAssert.ok(card.revision);
      r.refresh = async () => {
        if (reason === "account") f.binding = undefined;
        if (reason === "checkpoint")
          e.s.run("UPDATE job_runs SET checkpoint_json=NULL WHERE job_id=?", id);
        if (reason === "evidence" || reason === "skill")
          e.s.run(
            "UPDATE harness_trials SET contrast_summary_md='记录已变更' WHERE root_job_id=?",
            id,
          );
      };
      const result = await choose(r, card);
      r.refresh = async () => {};
      f.binding = prev;
      const row = e.s.get(
        "SELECT status, decided_via FROM approval_tickets WHERE ticket_id=?",
        card.id,
      );
      NodeAssert.equal(row.status, "revoked");
      NodeAssert.equal(row.decided_via, "system_revoke");
      NodeAssert.equal(f.job(id).status, "blocked");
      NodeAssert.equal(
        e.s.get("SELECT count(*) n FROM action_executions WHERE ticket_id=?", card.id).n,
        0,
      );
      NodeAssert.equal(result.status, 409);
      NodeAssert.equal((await choose(r, card)).status, 409);
      NodeAssert.ok(!(await r.call("inbox")).body.tickets.some((t) => t.id === card.id));
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "phone re-review discloses only the exact new experience and binds a fresh conflict",
  async (t) => {
    const r = rig(t),
      { f } = r,
      e = f.engine();
    await r.pair();
    const file = NodePath.join(e.s.vault(botFor(e.s, f.botId)), "EXPERIENCE.md");
    const original = "不相关的旧经验\n";
    NodeFS.writeFileSync(file, original, { mode: 0o600 });
    const prepare = async (target = "EXPERIENCE.md") => {
      const trialId = startTrial(e, {
        botId: f.botId,
        generation: 1,
        key: NodeCrypto.randomUUID(),
        once: true,
        draft: "- 校对\n- 校对",
        target,
      });
      const { id } = e.s.get("SELECT root_job_id id FROM harness_trials WHERE trial_id=?", trialId);
      await e.active.get(id);
      return (await r.call("inbox")).body.tickets.find((t) => t.jobId === id);
    };
    const first = await prepare(),
      second = await prepare();
    NodeAssert.equal(first.conflict, false);
    for (const card of [first, second]) {
      NodeAssert.ok(card.revision);
      NodeAssert.match(card.detail, /EXPERIENCE\.md\n\+ 对照 .+重复 1→0/u);
      NodeAssert.ok(!card.detail.includes(original));
      const { offer } = JSON.parse(f.job(card.jobId).scope_json);
      NodeAssert.ok(card.detail.endsWith("+ " + offer.addition));
      NodeAssert.ok(
        f
          .engine()
          .snapshot()
          .tickets.find((t) => t.id === card.id)
          .prompt.includes(original),
      );
    }
    for (const card of [first, second]) {
      NodeAssert.equal((await choose(r, card)).status, 200);
      await e.active.get(card.jobId);
    }
    const replaced = (await r.call("inbox")).body.tickets[0];
    NodeAssert.ok(replaced.conflict);
    NodeAssert.match(replaced.title, /已变化.*重新确认/u);
    NodeAssert.equal(replaced.detail, second.detail);
    NodeAssert.notEqual(replaced.revision, second.revision);
    NodeAssert.equal((await choose(r, second)).status, 409);
    NodeAssert.equal((await choose(r, { ...replaced, revision: second.revision })).status, 409);
    NodeAssert.equal((await choose(r, replaced)).status, 200);
    await e.active.get(second.jobId);
    NodeAssert.equal(
      NodeFS.readFileSync(file, "utf8"),
      original + [first, second].map((x) => x.detail.split("+ ")[1] + "\n").join(""),
    );
    NodeAssert.deepEqual(approvedRecipes(e, f.botId), ["dedupe"]);
    const draft = "- 早班\n  - 核对附件\n- 晚班\n  - 核对附件";
    const trialId = startTrial(e, {
      botId: f.botId,
      generation: 1,
      key: NodeCrypto.randomUUID(),
      once: true,
      draft,
      adopt: "reference",
    });
    const trial = e.s.get("SELECT * FROM harness_trials WHERE trial_id=?", trialId);
    await e.active.get(trial.root_job_id);
    NodeAssert.equal(f.job(trial.ref_job_id).summary_md, draft);
    NodeAssert.equal((await r.call("inbox")).body.tickets.length, 0);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "phone can save an evidenced skill once, never grant its use or write memory",
  async (t) => {
    const r = rig(t),
      { f } = r,
      e = f.engine();
    await r.pair();
    const offer = async (target) => {
      const trial = startTrial(e, {
        botId: f.botId,
        generation: 1,
        key: NodeCrypto.randomUUID(),
        once: true,
        draft: "- 核查日程\n- 核查日程",
        target,
      });
      const id = e.s.get("SELECT root_job_id id FROM harness_trials WHERE trial_id=?", trial).id;
      await e.active.get(id);
      return (await r.call("inbox")).body.tickets.find((c) => c.jobId === id);
    };
    const skill = await offer("skills/*.md");
    NodeAssert.ok(skill.revision);
    NodeAssert.match(skill.detail, /仍须逐次审批/u);
    NodeAssert.equal(e.snapshot().skills.length, 0);
    NodeAssert.equal((await choose(r, skill, "approve", { required_tools: [] })).status, 400);
    NodeAssert.equal((await choose(r, skill)).body.outcome, "approved");
    await e.active.get(skill.jobId);
    NodeAssert.equal((await choose(r, skill)).status, 409);
    NodeAssert.equal(e.snapshot().skills.length, 1);
    const record = e.s.get("SELECT required_tools_json,max_risk_level FROM bot_skills");
    NodeAssert.deepEqual(JSON.parse(record.required_tools_json), ["provider.send"]);
    NodeAssert.equal(record.max_risk_level, "L3");
    const memory = await offer("MEMORY.md");
    NodeAssert.equal(memory.revision, null);
    NodeAssert.equal((await choose(r, { ...memory, revision: skill.revision })).status, 409);
    NodeAssert.equal(f.job(memory.jobId).status, "needs_approval");
    NodeAssert.ok(!NodeFS.existsSync(NodePath.join(e.s.vault(botFor(e.s, f.botId)), "MEMORY.md")));
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "mobile sandbox and merge cards identify even same-name checkouts and show every safe hunk",
  async (t) => {
    const r = rig(t),
      e = r.f.engine();
    await r.pair();
    const first = project(r.f),
      id = await first.start();
    const get = async (jobId) =>
      (await r.call("inbox")).body.tickets.find((t) => t.jobId === jobId);
    const check = await get(id);
    NodeAssert.ok(check.revision);
    NodeAssert.match(check.detail, /fixture.+main.+build\.mjs/u);
    NodeAssert.ok(!check.detail.includes(first.repo));
    NodeAssert.equal((await choose(r, check)).status, 200);
    await e.active.get(id);
    const merge = await get(id);
    NodeAssert.ok(merge.revision);
    NodeAssert.match(merge.detail, /fixture.+main/u);
    NodeAssert.match(merge.detail, /-old\n\+new/u);
    NodeAssert.equal(merge.detail, r.f.ticket().prompt);
    NodeAssert.equal((await choose(r, merge, "reject")).status, 200);
    NodeAssert.equal(first.read(), "old\n");
    const second = project(r.f),
      other = await get(await second.start());
    NodeAssert.match(other.detail, /fixture.+main.+build\.mjs/u);
    NodeAssert.notEqual(other.detail, check.detail);
    NodeAssert.equal((await choose(r, other, "reject")).status, 200);
    NodeAssert.equal(second.read(), "old\n");
    // Only the review of this complete, unredacted diff can merge it.
    const third = project(r.f),
      next = await third.start();
    NodeAssert.equal((await choose(r, await get(next))).status, 200);
    await e.active.get(next);
    const approved = await get(next);
    NodeAssert.equal((await choose(r, { ...approved, revision: merge.revision })).status, 409);
    NodeAssert.equal(third.read(), "old\n");
    NodeAssert.equal((await choose(r, approved)).body.outcome, "approved");
    await e.active.get(next);
    NodeAssert.equal(third.read(), "new\n");
    NodeAssert.equal(
      e.s.get("SELECT decided_via FROM approval_tickets WHERE ticket_id=?", approved.id)
        .decided_via,
      "mobile_pwa",
    );
    const local = project(r.f, (repo) => {
      NodeFS.writeFileSync(
        NodePath.join(repo, "build.mjs"),
        'import fs from "node:fs";fs.writeFileSync("answer.txt","./notes/today.md\\n")',
      );
    });
    const p = await local.start();
    NodeAssert.equal((await choose(r, await get(p))).status, 200);
    await e.active.get(p);
    const privateCard = await get(p);
    NodeAssert.match(r.f.ticket().prompt, /notes\/today/u);
    NodeAssert.equal(privateCard.revision, null);
    NodeAssert.ok(!JSON.stringify(privateCard).includes("today"));
    NodeAssert.equal(
      (await choose(r, { ...privateCard, revision: approved.revision })).status,
      409,
    );
    NodeAssert.equal(local.read(), "old\n");
  },
);

NodeTest.test(
  "elapsed heartbeats tolerate small clock corrections, but never extend a grant or device",
  async (t) => {
    const r = rig(t);
    await r.pair();
    const stream = await r.stream();
    await stream.next();
    await r.advance(2000);
    r.f.now -= 1;
    NodeAssert.equal((await r.manage("getStatus")).enabled, true);
    NodeAssert.equal((await r.call("inbox")).status, 200);
    await r.advance(8000);
    await t.test("heartbeat follows elapsed time", { timeout: 1000 }, async () => {
      await stream.next();
    });
    r.elapsed += 4001;
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
    await stream.closed;
    NodeAssert.equal(r.server.listening, false);
    const clock = { now: 1700000000000 };
    let elapsed = 0;
    const auth = grants(clock),
      s = new RemoteSessions(
        auth,
        () => clock.now,
        () => elapsed,
      );
    const p = await s.pair();
    elapsed += 120000;
    await NodeAssert.rejects(s.exchange(p.code, peer, ""));
    const q = await s.pair();
    const device = await s.exchange(q.code, peer, "");
    elapsed += 900000;
    await NodeAssert.rejects(s.authenticate("Bearer " + device.token, nonce(clock.now), peer));
    NodeAssert.deepEqual(s.devicesView(), []);
    const third = await s.pair();
    clock.now = third.expiresAt;
    await NodeAssert.rejects(s.exchange(third.code, peer, ""));
    const other = await s.pair();
    const last = await s.exchange(other.code, peer, "");
    clock.now--;
    await NodeAssert.rejects(s.authenticate("Bearer " + last.token, nonce(clock.now), peer));
    NodeAssert.deepEqual(s.devicesView(), []);
    s.close();
  },
);
NodeTest.test(
  "a large wall-clock discontinuity fails closed even before an elapsed heartbeat",
  async (t) => {
    const r = rig(t);
    await r.pair();
    r.f.now -= 120000;
    NodeAssert.equal((await r.manage("getStatus")).enabled, false);
    NodeAssert.equal(r.server.listening, false);
  },
);

NodeTest.test(
  "ambient cookies never authorize requests and only a top-level navigation may enter from another site",
  async (t) => {
    const r = rig(t);
    const p = await r.enable();
    const cookie = "same_host=ambient";
    const get = (url, headers) => r.call(url, null, { headers });
    for (const url of [
      "/",
      "/app.css",
      "/app.js",
      "/worker.js",
      "/manifest.webmanifest",
      "/sine.svg",
    ]) {
      const page = await get(url, { cookie });
      NodeAssert.equal(page.status, 200, url);
      privateHeaders(page);
      NodeAssert.equal(page.headers["set-cookie"], undefined);
      NodeAssert.ok(!page.body.includes(cookie));
    }
    for (const site of ["cross-site", "same-site"]) {
      const nav = {
        cookie,
        "sec-fetch-site": site,
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      };
      NodeAssert.equal((await get("/", nav)).status, 200);
      for (const bad of [
        { "sec-fetch-site": site },
        { ...nav, "sec-fetch-mode": "cors" },
        { ...nav, "sec-fetch-dest": "iframe" },
        { ...nav, origin: "https://other.invalid" },
        { ...nav, host: "example.invalid" },
        { ...nav, forwarded: "for=peer" },
        { ...nav, via: "proxy" },
      ])
        NodeAssert.equal((await get("/", bad)).status, 403);
      for (const url of ["/app.js", "/worker.js", "/debug", "inbox", "events"])
        NodeAssert.equal((await get(url, nav)).status, 403);
    }
    NodeAssert.equal(
      (await r.call("pair/exchange", { code: p.code }, { headers: { cookie } })).status,
      403,
    );
    await r.pair(p);
    NodeAssert.equal((await get("inbox", { cookie })).status, 403);
    NodeAssert.equal((await get("inbox", { "sec-fetch-site": "same-site" })).status, 403);
    NodeAssert.equal((await get("inbox", {})).status, 200);
  },
);

NodeTest.test(
  "a valid 91st request backs off without losing the device, disclosing a token or spending writes",
  async (t) => {
    const r = rig(t);
    await r.pair();
    const used = nonce(r.f.now);
    const inbox = (value) => r.call("inbox", null, { headers: { "x-sine-nonce": value } });
    const mark = t.mock.method(r.auth, "mark");
    NodeAssert.equal((await inbox(used)).status, 200);
    for (let i = 1; i < 90; i++) NodeAssert.equal((await r.call("inbox")).status, 200);
    const limited = nonce(r.f.now);
    const response = await inbox(limited);
    NodeAssert.equal(response.status, 429);
    privateHeaders(response);
    NodeAssert.equal(response.headers["retry-after"], "60");
    NodeAssert.match(response.body.issue, /频繁/u);
    NodeAssert.ok(!JSON.stringify(response.body).includes(r.token));
    NodeAssert.equal((await inbox(used)).status, 401);
    NodeAssert.equal((await inbox(limited)).status, 401);
    NodeAssert.equal((await inbox("")).status, 401);
    NodeAssert.equal(
      (await r.call("inbox", null, { headers: { authorization: "Bearer bad" } })).status,
      401,
    );
    NodeAssert.equal((await r.call("jobs", r.f.input)).status, 429);
    NodeAssert.equal((await r.call("remote.listDevices", {})).status, 403);
    NodeAssert.equal(r.f.engine().snapshot().jobs.length, 0);
    NodeAssert.equal(mark.mock.callCount(), 90);
    const device = (await r.manage("listDevices")).devices[0];
    await r.advance(59999);
    NodeAssert.equal((await r.call("inbox")).headers["retry-after"], "1");
    await r.advance(1);
    NodeAssert.equal((await r.call("inbox")).status, 200);
    NodeAssert.equal((await r.manage("listDevices")).devices[0].id, device.id);
    await r.manage("revokeDevice", { deviceId: device.id });
    NodeAssert.equal((await r.call("inbox")).status, 401);
  },
);

NodeTest.test(
  "a full throttle cache cannot turn a rejected nonce into a delayed write",
  async (t) => {
    const clock = { now: 1700000000000 },
      auth = grants(clock);
    const mark = t.mock.method(auth, "mark");
    const s = new RemoteSessions(
      auth,
      () => clock.now,
      () => clock.now,
    );
    const grant = await s.pair(),
      paired = await s.exchange(grant.code, peer, "");
    const check = (value = nonce(clock.now)) =>
      s.authenticate("Bearer " + paired.token, value, peer);
    for (let i = 0; i < 2048; i++) {
      const reply = await check();
      NodeAssert.equal(reply.retryAfter, i < 90 ? 0 : 60);
    }
    clock.now += 59999;
    const last = nonce(clock.now);
    const limited = await check(last);
    NodeAssert.equal(limited.retryAfter, 1);
    NodeAssert.equal(limited.access.seen.size, 2048);
    await NodeAssert.rejects(check(last));
    clock.now++;
    await NodeAssert.rejects(check(last));
    NodeAssert.equal(mark.mock.callCount(), 90);
    NodeAssert.equal((await check()).retryAfter, 0);
    NodeAssert.equal(mark.mock.callCount(), 91);
    NodeAssert.equal(s.devicesView().length, 1);
    s.close();
  },
);

NodeTest.test(
  "only safe repository headers in a real merge may include relative paths; counts stay readable",
  () => {
    const fraction = "重复 1→0，命中 0/2→2/2，补丁 0/0→0/0";
    NodeAssert.equal(mobileText(fraction, 100), fraction);
    const diff =
      "diff --git a/src/lib/test.js b/src/lib/test.js\n--- a/src/lib/test.js\n+++ b/src/lib/test.js\n@@ -1 +1 @@\n-old\n+new";
    NodeAssert.equal(mobileText(diff, 16384, true, true), diff);
    NodeAssert.throws(() => mobileText(diff, 16384, true));
    for (const path of [
      ".config/private",
      "src/../x",
      "src/.hidden",
      "~/.ssh/config",
      "src/SOUL.md",
      "src/rules.json",
      "/Users/demo",
      "src//key",
      "src/.env.local",
      "a/credentials.json",
    ]) {
      NodeAssert.throws(
        () => mobileText(diff.replaceAll("src/lib/test.js", path), 16384, true, true),
        path,
      );
    }
    for (const content of [
      "+ ./current",
      "- notes/private.md",
      "+ /etc/passwd",
      "- settings/.secret",
      "- docs/../../private",
      "+ name∕file",
      "+ ＳＯＵＬ．ｍｄ",
      "- autonoMy-tier",
      "+ L3-GATE",
      "+ caPaBility_json",
      "- ＭＥＭＯＲＹ．ｍｄ",
      "+ ru_les.json",
    ])
      NodeAssert.throws(() => mobileText(diff + "\n" + content, 16384, true, true), content);
  },
);

NodeTest.test(
  "remote administration rejects hidden fields and accessors without evaluating them",
  async (t) => {
    const r = rig(t);
    let reads = 0;
    const getter = Object.defineProperty({}, "enable", {
      enumerable: true,
      get: () => {
        reads++;
        return true;
      },
    });
    for (const input of [
      getter,
      Object.assign(Object.create({ extra: "x" }), { enable: true }),
      Object.defineProperty({ enable: true }, "extra", { value: true }),
      { enable: true, [Symbol("extra")]: true },
    ]) {
      NodeAssert.equal((await r.manage("createPairSession", input)).ok, false);
      NodeAssert.equal(reads, 0);
      NodeAssert.equal(r.bindings.length, 0);
    }
  },
);

NodeTest.test(
  "Darwin interface pinning reads back the real bound interface and rejects a mismatched listener",
  async () => {
    const helper = NodePath.join(native, "SineTailnet");
    const run = (args, input) =>
      NodeChildProcess.execFileSync("/usr/bin/clang", ["-Wall", "-Wextra", "-Werror", ...args], {
        input,
      });
    run(["divano/macos/Packaging/Tailnet.c", "-o", helper]);
    await verifyTailnetHelper(helper);
    const probe = NodePath.join(native, "PinLoopback");
    run(
      ["-x", "c", "-I", "divano/macos/Packaging", "-", "-o", probe],
      String.raw`
#define main production_main
#include "Tailnet.c"
#undef main
#include <unistd.h>
int main(void) {
  int fd = socket(AF_INET, SOCK_STREAM, 0);
  struct sockaddr_in local = { .sin_len = sizeof local, .sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK) };
  if (fd < 0 || bind(fd, (struct sockaddr *)&local, sizeof local) || listen(fd, 1)) return 1;
  unsigned int index = if_nametoindex("lo0"), bound = 0;
  socklen_t size = sizeof bound;
  if (pin_interface(fd,0) || !pin_interface(fd,index)) return 2;
  if (getsockopt(fd,IPPROTO_IP,IP_BOUND_IF,&bound,&size) || size != sizeof bound || bound != index) return 3;
  return close(fd);
}
`,
    );
    NodeChildProcess.execFileSync(probe, [], { env: {}, timeout: 10000 });
  },
);

NodeTest.test("native helpers must be preflighted, private and unchanged until use", async (t) => {
  const { root } = rig(t).f;
  const issue = "无法核实测试组件。";
  const valid = (error) => safeIssue(error) === issue;
  const file = NodePath.join(root, "SineRename");
  const source = NodePath.join(native, "SineRename");
  const open = () => nativeHelper("SineRename", issue, file);
  await NodeAssert.rejects(open().prepare(), valid);
  NodeFS.symlinkSync(source, file);
  await NodeAssert.rejects(open().prepare(), valid);
  NodeFS.unlinkSync(file);
  NodeFS.linkSync(source, file);
  await NodeAssert.rejects(open().prepare(), valid);
  NodeFS.unlinkSync(file);
  NodeFS.copyFileSync(source, file);
  for (const mode of [0o600, 0o722, 0o770, 0o4700]) {
    NodeFS.chmodSync(file, mode);
    await NodeAssert.rejects(open().prepare(), valid);
  }
  NodeFS.chmodSync(file, 0o700);
  const h = open();
  NodeAssert.throws(h.ready, valid);
  await NodeAssert.rejects(h.prepare(AbortSignal.abort()), valid);
  await h.prepare();
  NodeAssert.equal(h.ready(), file);
  await h.prepare();
  NodeFS.renameSync(file, file + ".old");
  NodeFS.copyFileSync(source, file);
  NodeAssert.throws(h.ready, valid);
  await NodeAssert.rejects(h.prepare(), valid);
  await NodeAssert.rejects(nativeHelper("SineTailnet", issue, file).prepare(), valid);
});
