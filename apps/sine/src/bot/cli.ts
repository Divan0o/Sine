import { NodeChildProcess, NodeCrypto, NodeFS, NodeNet, NodePath, deadline } from "./platform.ts";
import { privateDirectoryId } from "./files.ts";
import { botFor, authorized, isTrialJob, jobFor } from "./domain.ts";
import { validCheckpoint } from "./checkpoint.ts";
import { recordId, invalid, need, localError, safeIssue, assertSafeStoreFile } from "./guards.ts";
import { delegate } from "./handoff.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { Level } from "./policy.ts";

const denied = "本机任务授权无效，请重新授权。";
export function checkUid(value: string) {
  need(process.getuid && value === String(process.getuid()) + "\n", denied);
}
export function socketPath(root: string, socketName = "sine.sock", issue = denied) {
  need(
    typeof root === "string" &&
      NodePath.isAbsolute(root) &&
      root !== NodePath.sep &&
      /^[A-Za-z0-9_-]+\.sock$/u.test(socketName) &&
      typeof process.getuid === "function",
    issue,
  );
  const standard = NodePath.join(root, socketName);
  if (Buffer.byteLength(standard) < 104) return standard;
  // Keep the token in the vault. Only the socket moves into a private,
  // deterministic directory derived from the same inode as the C client.
  const name = "sine-" + process.getuid() + "-" + privateDirectoryId(root);
  const dir = NodePath.join("/private/tmp", name);
  try {
    if (!NodeFS.lstatSync(dir, { throwIfNoEntry: false })) NodeFS.mkdirSync(dir, { mode: 0o700 });
  } catch {
    throw localError(issue);
  }
  privateDirectoryId(dir);
  const fallback = NodePath.join(dir, socketName);
  need(Buffer.byteLength(fallback) < 104, issue);
  return fallback;
}
export function removeSocketDir(path: string, root: string) {
  const dir = NodePath.dirname(path);
  if (dir !== NodePath.resolve(root))
    try {
      privateDirectoryId(dir);
      NodeFS.rmdirSync(dir);
    } catch {
      /* An overlapping listener or a retained file owns the directory. */
    }
}
export function listenUnixSocket(
  server: NodeNet.Server,
  path: string,
  issue: string,
  onListening?: () => void,
  onFailure?: () => void,
  staleIssue = invalid,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (errIssue = issue) => {
      if (settled) return;
      settled = true;
      server.off("error", onServerError);
      onFailure?.();
      reject(localError(errIssue));
    };
    const onServerError = () => fail(issue);
    try {
      need(Buffer.byteLength(path) < 104, issue);
    } catch {
      fail(issue);
      return;
    }
    const bind = () => {
      server.once("error", onServerError);
      server.listen(path, () => {
        try {
          NodeFS.chmodSync(path, 0o600);
          const st = NodeFS.lstatSync(path);
          need(
            st.isSocket() && st.uid === process.getuid?.() && (st.mode & 0o7777) === 0o600,
            issue,
          );
          onListening?.();
          if (settled) return;
          settled = true;
          server.off("error", onServerError);
          resolve();
        } catch {
          fail(issue);
        }
      });
    };
    let st: NodeFS.Stats | undefined;
    try {
      st = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    } catch {
      fail(issue);
      return;
    }
    if (!st) {
      bind();
      return;
    }
    if (!st.isSocket() || st.uid !== process.getuid?.()) {
      fail(staleIssue);
      return;
    }
    const existing = st;
    const probe = NodeNet.createConnection(path);
    probe.setTimeout(1000, () => {
      probe.destroy();
      fail(issue);
    });
    probe.once("connect", () => {
      probe.destroy();
      fail(issue);
    });
    probe.once("error", (error) => {
      try {
        need("code" in error && error.code === "ECONNREFUSED", staleIssue);
        const current = NodeFS.lstatSync(path);
        need(
          current.isSocket() &&
            current.uid === process.getuid?.() &&
            current.ino === existing.ino &&
            current.dev === existing.dev,
          staleIssue,
        );
        NodeFS.unlinkSync(path);
        bind();
      } catch {
        fail(issue);
      }
    });
  });
}
const MAX_PEER_UID_BYTES = 64;
export function verifyPeer(
  tool: string,
  socket: NodeNet.Socket,
  onValid: () => void,
  onInvalid: () => void,
  timeoutMs = 1200,
  extraDescriptor = false,
): () => void {
  let done = false;
  let bytes = 0;
  const chunks: Buffer[] = [];
  let peer: NodeChildProcess.ChildProcess | null = null;
  let cancelDeadline: ReturnType<typeof deadline> | null = null;
  const stopPeer = () => {
    if (peer && peer.exitCode === null && peer.signalCode === null) {
      try {
        peer.kill("SIGKILL");
      } catch {
        /* Process already exited. */
      }
    }
  };
  const finish = (valid: boolean) => {
    if (done) return;
    done = true;
    if (cancelDeadline) {
      cancelDeadline();
      cancelDeadline = null;
    }
    socket.off("close", cancel);
    if (!valid || socket.destroyed) {
      stopPeer();
      onInvalid();
      return;
    }
    // libuv clears O_NONBLOCK on the shared file description when passing it
    // to the peer verifier. Restore it before I/O, or a full socket blocks the
    // entire daemon (including cancellations). Fail closed on an unknown ABI.
    const pipe = (socket as unknown as { _handle?: { setBlocking?: (value: boolean) => number } })
      ._handle;
    if (pipe?.setBlocking?.(false) !== 0) {
      onInvalid();
      return;
    }
    onValid();
  };
  const cancel = () => finish(false);
  socket.once("close", cancel);
  cancelDeadline = deadline(timeoutMs, cancel);
  try {
    peer = NodeChildProcess.spawn(tool, ["--peer"], {
      stdio: extraDescriptor ? ["ignore", "pipe", "ignore", socket] : [socket, "pipe", "ignore"],
      env: {},
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    peer.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      bytes += buf.length;
      if (bytes > MAX_PEER_UID_BYTES) {
        finish(false);
        return;
      }
      chunks.push(buf);
    });
    peer.on("error", () => finish(false));
    peer.on("close", (code, signal) => {
      if (done || code !== 0 || signal !== null || socket.destroyed) {
        finish(false);
        return;
      }
      try {
        checkUid(Buffer.concat(chunks, bytes).toString("utf8"));
      } catch {
        finish(false);
        return;
      }
      finish(true);
    });
  } catch {
    finish(false);
  }
  return cancel;
}
export class JobCli {
  private e: BotEngine;
  private tool: string;
  readonly path: string;
  private grants = new Map<string, { token: Buffer; expires: number; generation: number }>();
  private sockets = new Set<NodeNet.Socket>();
  private server: NodeNet.Server;
  private readonly refresh: (signal: AbortSignal) => Promise<void>;
  constructor(
    e: BotEngine,
    tool: string,
    refresh: (signal: AbortSignal) => Promise<void> = async () => {},
  ) {
    this.refresh = refresh;
    this.e = e;
    this.tool = tool;
    this.path = socketPath(e.s.root);
    this.server = NodeNet.createServer((socket) => this.open(socket));
    this.server.maxConnections = 8;
    this.server.on("error", () => this.close());
  }
  listen() {
    return listenUnixSocket(
      this.server,
      this.path,
      denied,
      () => this.clearStale(),
      () => this.close(),
      invalid,
    );
  }
  private clearStale() {
    // Only the successful listener may discard grants from a crashed daemon.
    for (const name of NodeFS.readdirSync(this.e.s.root)) {
      const id = name.slice(0, -4);
      if (!name.endsWith(".cap") || !recordId(id)) continue;
      const file = this.file(id);
      const st = assertSafeStoreFile(file, denied);
      if (!st || st.uid !== process.getuid?.() || (st.mode & 0o7777) !== 0o600 || st.size !== 102)
        continue;
      const line = NodeFS.readFileSync(file, "utf8");
      if (line.startsWith(id + " ") && /^[a-f0-9]{64}\n$/u.test(line.slice(37)))
        NodeFS.unlinkSync(file);
    }
  }
  private file(id: string) {
    need(recordId(id), denied);
    return NodePath.join(this.e.s.root, id + ".cap");
  }
  private requireJob(id: string) {
    const { s, provider } = this.e;
    const j = jobFor(s, id);
    need(
      botFor(s, j.bot_id).role !== "worker" &&
        !isTrialJob(j) &&
        !JSON.parse(j.scope_json).project &&
        ["needs_approval", "running"].includes(j.status) &&
        authorized(s, j, provider) &&
        validCheckpoint(s, j),
      denied,
    );
    return j;
  }
  grant(id: string) {
    const j = this.requireJob(id);
    need(this.server.listening, denied);
    this.revoke(id);
    const token = NodeCrypto.randomBytes(32);
    NodeFS.writeFileSync(this.file(id), id + " " + token.toString("hex") + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    this.grants.set(id, { token, expires: this.e.clock() + 600000, generation: j.auth_generation });
    return id;
  }
  revoke(id: string) {
    const grant = this.grants.get(id);
    if (!grant) return;
    grant.token.fill(0);
    this.grants.delete(id);
    const file = this.file(id);
    const st = assertSafeStoreFile(file, denied);
    if (st && st.uid === process.getuid?.()) NodeFS.unlinkSync(file);
  }
  sweep() {
    for (const [id, g] of this.grants) {
      if (
        this.e.clock() >= g.expires ||
        !["needs_approval", "running"].includes(jobFor(this.e.s, id).status)
      )
        this.revoke(id);
    }
  }
  private async handle(line: string, socket: NodeNet.Socket) {
    const [id, job_capability_token, verb, target, requested, ...rest] = line.split(" ");
    need(
      id &&
        recordId(id) &&
        job_capability_token &&
        /^[a-f0-9]{64}$/u.test(job_capability_token) &&
        !rest.length,
      denied,
    );
    const grant = this.grants.get(id);
    need(
      grant &&
        this.e.clock() < grant.expires &&
        NodeCrypto.timingSafeEqual(grant.token, Buffer.from(job_capability_token, "hex")),
      denied,
    );
    if (verb === "handoff") {
      const controller = new AbortController();
      socket.once("close", () => controller.abort());
      await this.refresh(controller.signal);
      need(
        !socket.destroyed &&
          !this.e.closing &&
          this.grants.get(id) === grant &&
          this.e.clock() < grant.expires,
        denied,
      );
    }
    const j = this.requireJob(id);
    need(grant.generation === j.auth_generation, denied);
    if (verb === "handoff") {
      need(target && recordId(target), denied);
      return delegate(
        this.e,
        {
          parentId: id,
          botId: target,
          requested: requested as Level | undefined,
          prompt: j.input_prompt,
          key: NodeCrypto.randomUUID(),
        },
        "cli",
      );
    }
    need(target === undefined, denied);
    if (verb === "status") return j.status;
    need(verb === "cancel", denied);
    this.e.cancel(id);
    return "cancelled";
  }
  private open(socket: NodeNet.Socket) {
    this.sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => this.sockets.delete(socket));
    socket.setTimeout(3000, () => socket.destroy());
    socket.pause();
    verifyPeer(
      this.tool,
      socket,
      () => socket.resume(),
      () => socket.destroy(),
    );
    let data = "";
    socket.on("data", async (part) => {
      data += String(part);
      if (data.length > 384) {
        socket.destroy();
        return;
      }
      if (!data.includes("\n")) return;
      socket.pause();
      try {
        need(data.indexOf("\n") === data.length - 1, denied);
        const reply = await this.handle(data.slice(0, -1), socket);
        socket.end("ok " + reply + "\n");
      } catch {
        socket.end(safeIssue(localError(denied)) + "\n");
      }
    });
  }
  close() {
    if (this.server.listening) this.server.close(() => removeSocketDir(this.path, this.e.s.root));
    for (const socket of this.sockets) socket.destroy();
    for (const id of this.grants.keys())
      try {
        this.revoke(id);
      } catch {
        /* Revoked in memory; do not touch a substituted file. */
      }
  }
}
