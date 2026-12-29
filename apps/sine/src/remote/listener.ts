import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { privatePort } from "../../../../divano/macos/native/remotePolicy.mjs";
import { NodeHttps, NodeNet } from "../bot/platform.ts";
import {
  exact,
  localError,
  need,
  recordId,
  safeIssue,
  strictObject,
  invalid,
} from "../bot/guards.ts";
import { headers, remoteRequest, refuse, type Runtime } from "./http.ts";
import { RemoteSessions, denied, type Credentials } from "./sessions.ts";
import {
  MacTailnet,
  bindFailed,
  buildPreflight,
  disconnected,
  identical,
  isTailAddress,
  noCertificate,
  type Endpoint,
  type PreflightResult,
} from "./tailnet.ts";

export { privatePort };
type Network = Pick<MacTailnet, "inspect" | "certificate" | "connected" | "bind"> &
  Partial<Pick<MacTailnet, "preflight">>;
type Operation = "getStatus" | "createPairSession" | "listDevices" | "revokeDevice";
const policy = "本机管理策略不允许远程审批。";
const issues = new Map([
  [policy, "policy"],
  [disconnected, "network"],
  [bindFailed, "bind"],
  [noCertificate, "certificate"],
  [denied, "pair"],
  [invalid, "request"],
]);
const origin = (endpoint: Endpoint) => `https://${endpoint.dns}:${privatePort}`;
const getStatusKeys = new Set(["inspect"]);

function parseGetStatus(input: unknown): boolean {
  const record = strictObject(input, getStatusKeys);
  const keys = Object.keys(record);
  if (keys.length === 0) return false;
  need(keys.length === 1 && record.inspect === true, invalid);
  return true;
}

export function loopback(request: {
  socket: {
    localAddress?: string | undefined;
    remoteAddress?: string | undefined;
    localPort?: number | undefined;
  };
  headers: Record<string, unknown>;
}) {
  const { socket, headers: h } = request;
  const host = `127.0.0.1:${socket.localPort}`;
  return (
    socket.remoteAddress === "127.0.0.1" &&
    socket.localAddress === "127.0.0.1" &&
    Number.isInteger(socket.localPort) &&
    h.host === host &&
    (h.origin === undefined || h.origin === "http://" + host) &&
    !Object.keys(h).some((key) => /^(?:forwarded|x-forwarded-.+|x-real-ip|via)$/iu.test(key))
  );
}

function badRequest(socket: { writable: boolean; destroy(): unknown; end(body: string): unknown }) {
  if (!socket.writable) return socket.destroy();
  socket.end(
    "HTTP/1.1 400 Bad Request\r\n" +
      Object.entries(headers)
        .map(([k, v]) => k + ": " + v + "\r\n")
        .join("") +
      "Content-Length: 0\r\n\r\n",
  );
}

// A listener is never rebound. A new explicit opt-in creates a fresh object and
// credential namespace, even when Tailscale reconnects with the same address.
class Listener {
  readonly sessions: RemoteSessions;
  readonly stop = new AbortController();
  readonly network: Network;
  private readonly runtime: Runtime;
  private readonly failed: (reason: string) => void;
  private readonly sockets = new Set<NodeNet.Socket>();
  private server?: NodeHttps.Server;
  private expires = 0;
  private lastCheck = 0;
  private wallAtCheck = 0;
  private inspecting = false;
  bound?: Endpoint;
  constructor(
    runtime: Runtime,
    auth: Credentials,
    network: Network,
    failed: (reason: string) => void,
  ) {
    this.network = network;
    this.runtime = runtime;
    this.failed = failed;
    this.sessions = new RemoteSessions(auth, runtime.engine.clock, runtime.elapsed);
  }
  close() {
    this.stop.abort();
    this.server?.close();
    this.sessions.close();
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
  }
  private checked() {
    this.lastCheck = this.sessions.elapsed();
    this.wallAtCheck = this.runtime.engine.clock();
  }
  connected() {
    const b = this.bound;
    if (!b || this.stop.signal.aborted) return false;
    try {
      const now = this.runtime.engine.clock(),
        age = this.sessions.elapsed() - this.lastCheck;
      if (
        this.network.connected(b) &&
        now < this.expires &&
        age >= 0 &&
        age <= 4000 &&
        Math.abs(now - this.wallAtCheck - age) <= 4000
      )
        return true;
    } catch {
      /* An unreadable interface list is a disconnect. */
    }
    this.failed(disconnected);
    return false;
  }
  private pulse() {
    const bound = this.bound;
    if (!bound || !this.connected()) return;
    this.sessions.sweep();
    if (this.inspecting || this.sessions.elapsed() - this.lastCheck < 1000) return;
    this.inspecting = true;
    return this.network
      .inspect(this.stop.signal)
      .then((next) => {
        need(this.connected() && identical(bound, next), disconnected);
        this.checked();
      })
      .catch(() => this.failed(disconnected))
      .finally(() => {
        this.inspecting = false;
      });
  }
  async open() {
    const signal = this.stop.signal;
    const b = await this.network.inspect(signal);
    need(!signal.aborted && /^utun[0-9]+$/u.test(b.name) && isTailAddress(b.address), disconnected);
    const pem = await this.network.certificate(b, signal);
    const ctx = {
      ...this.runtime,
      sessions: this.sessions,
      origin: origin(b),
      connected: () => this.connected(),
    };
    let server: NodeHttps.Server;
    try {
      const verified = await this.network.inspect(signal);
      need(!signal.aborted && identical(b, verified) && this.network.connected(b), disconnected);
      this.expires = pem.expiresAt;
      server = NodeHttps.createServer(
        {
          key: pem.key,
          cert: pem.cert,
          minVersion: "TLSv1.3",
          maxHeaderSize: 8192,
          handshakeTimeout: 5000,
          headersTimeout: 5000,
          requestTimeout: 15000,
          connectionsCheckingInterval: 1000,
        },
        (req, res) => {
          const { remoteAddress, localAddress } = req.socket;
          if (!this.connected() || !isTailAddress(remoteAddress) || localAddress !== b.address)
            return refuse(res);
          void remoteRequest(ctx, req, res, remoteAddress).catch(() => res.destroy());
        },
      );
    } finally {
      pem.key.fill(0);
    }
    this.server = server;
    server.maxConnections = 32;
    // Track raw sockets from accept, including incomplete TLS handshakes.
    server.on("connection", (socket) => {
      if (
        !(socket instanceof NodeNet.Socket) ||
        !this.connected() ||
        socket.localAddress !== b.address ||
        !isTailAddress(socket.remoteAddress)
      ) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    server.on("clientError", (_error, socket) => badRequest(socket));
    server.on("checkContinue", (_req, res) => refuse(res));
    server.on("checkExpectation", (_req, res) => refuse(res));
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        reject(localError(bindFailed));
        this.failed(bindFailed);
      };
      server.on("error", fail);
      const aborted = () => reject(localError(disconnected));
      signal.addEventListener("abort", aborted, { once: true });
      server.listen({ host: b.address, port: privatePort, exclusive: true, signal }, () => {
        signal.removeEventListener("abort", aborted);
        try {
          const addr = server.address();
          need(
            !signal.aborted &&
              typeof addr === "object" &&
              addr?.address === b.address &&
              addr.family === "IPv4" &&
              addr.port === privatePort,
            bindFailed,
          );
          this.network.bind(server, b);
          this.checked();
          this.bound = b;
          need(this.connected(), disconnected);
          void Effect.runPromise(
            Effect.sync(() => {
              void this.pulse();
            }).pipe(Effect.repeat(Schedule.spaced("200 millis"))),
            { signal },
          ).catch(() => {
            if (!signal.aborted) this.failed(disconnected);
          });
          resolve();
        } catch {
          fail();
        }
      });
    });
  }
}

export class RemoteApproval {
  private live: Listener | undefined;
  private problem: string | undefined;
  private preflightJob:
    | {
        controller: AbortController;
        promise: Promise<PreflightResult>;
        waiters: number;
        done: boolean;
      }
    | undefined;
  private readonly runtime: Runtime;
  private readonly auth: Credentials;
  private readonly network: Network;
  constructor(
    runtime: Runtime,
    auth: Credentials,
    network: Network = new MacTailnet(runtime.engine.clock),
  ) {
    this.runtime = runtime;
    this.auth = auth;
    this.network = network;
  }
  close() {
    const previous = this.live;
    const job = this.preflightJob;
    this.live = undefined;
    this.problem = undefined;
    this.preflightJob = undefined;
    job?.controller.abort();
    previous?.close();
  }
  private status(list = false) {
    const active = this.live;
    if (active?.bound && active.connected())
      return {
        ok: true,
        enabled: true,
        origin: origin(active.bound),
        pairExpiresAt: active.sessions.expiresAt,
        ...(list ? { devices: active.sessions.devicesView() } : {}),
      };
    return { ok: true, enabled: false, problem: this.problem, ...(list ? { devices: [] } : {}) };
  }
  private inspectPreflight(signal: AbortSignal): Promise<PreflightResult> {
    if (!this.auth.allowed) {
      return Promise.resolve(
        buildPreflight(
          { ok: false, stage: "policy", code: "policy_denied" },
          this.runtime.engine.clock(),
        ),
      );
    }
    let job = this.preflightJob;
    if (!job || job.controller.signal.aborted) {
      const controller = new AbortController();
      const timeout = AbortSignal.timeout(7000);
      const combined = AbortSignal.any([controller.signal, timeout]);
      const run = async (): Promise<PreflightResult> => {
        try {
          if (this.network.preflight) {
            const result = await this.network.preflight(combined);
            need(!controller.signal.aborted, invalid);
            if (timeout.aborted) {
              return buildPreflight(
                { ok: false, stage: "connection", code: "status_timeout" },
                this.runtime.engine.clock(),
              );
            }
            return result;
          }
          await this.network.inspect(combined);
          need(!controller.signal.aborted, invalid);
          if (timeout.aborted) {
            return buildPreflight(
              { ok: false, stage: "connection", code: "status_timeout" },
              this.runtime.engine.clock(),
            );
          }
          return buildPreflight({ ok: true }, this.runtime.engine.clock());
        } catch (error) {
          if (controller.signal.aborted) throw localError(invalid);
          if (timeout.aborted) {
            return buildPreflight(
              { ok: false, stage: "connection", code: "status_timeout" },
              this.runtime.engine.clock(),
            );
          }
          const issue = safeIssue(error);
          if (issue === noCertificate) {
            return buildPreflight(
              { ok: false, stage: "certificate", code: "cert_domain_missing" },
              this.runtime.engine.clock(),
            );
          }
          return buildPreflight(
            { ok: false, stage: "connection", code: "status_failed" },
            this.runtime.engine.clock(),
          );
        }
      };
      const entry = {
        controller,
        waiters: 0,
        done: false,
        promise: run().finally(() => {
          entry.done = true;
          if (this.preflightJob === entry) this.preflightJob = undefined;
        }),
      };
      this.preflightJob = entry;
      job = entry;
    }
    const active = job;
    active.waiters += 1;
    return new Promise<PreflightResult>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        active.waiters -= 1;
        if (!active.done && active.waiters === 0 && !active.controller.signal.aborted) {
          active.controller.abort();
        }
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(localError(invalid));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      active.promise.then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        (error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    });
  }
  async manage(method: Operation, input: unknown, signal: AbortSignal) {
    let starting: Listener | undefined;
    const interrupt = () => {
      if (starting && this.live === starting) this.close();
    };
    try {
      need(!signal.aborted, invalid);
      if (method === "getStatus") {
        const inspect = parseGetStatus(input);
        if (!inspect) return this.status(false);
        const preflight = await this.inspectPreflight(signal);
        need(!signal.aborted, invalid);
        return { ...this.status(false), preflight };
      }
      if (method === "listDevices") {
        exact(input);
        return this.status(true);
      }
      if (method === "revokeDevice") {
        if (input && typeof input === "object" && "all" in input) {
          need(exact(input, "all").all === true, invalid);
          this.close();
        } else {
          const { deviceId } = exact(input, "deviceId");
          need(this.live && recordId(deviceId), invalid);
          this.live.sessions.revoke(deviceId);
        }
        return this.status(true);
      }
      need(method === "createPairSession", invalid);
      // A forbidden device must not even request a certificate or probe the tunnel.
      need(this.auth.allowed, policy);
      if (!this.live) {
        need(exact(input, "enable").enable === true, invalid);
        const listener = new Listener(this.runtime, this.auth, this.network, (reason) => {
          if (this.live === listener) {
            this.close();
            this.problem = issues.get(reason) ?? "network";
          }
        });
        starting = this.live = listener;
        signal.addEventListener("abort", interrupt, { once: true });
        await listener.open();
      } else exact(input);
      const live = this.live;
      need(live?.connected() && (!starting || live === starting), disconnected);
      const pair = await live.sessions.pair(signal);
      need(!signal.aborted && this.live === live && live.connected(), disconnected);
      return { ...this.status(true), pair };
    } catch (error) {
      interrupt();
      const issue = issues.get(safeIssue(error)) ?? (starting ? "network" : "pair");
      return { ok: false, issue };
    } finally {
      signal.removeEventListener("abort", interrupt);
    }
  }
}
