import { NodeChildProcess, NodeCrypto, NodeFS, NodeNet, NodePath } from "./platform.ts";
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
function socketPath(root: string) {
  const standard = NodePath.join(root, "sine.sock");
  if (Buffer.byteLength(standard) < 104) return standard;
  // Keep the token in the vault. Only the socket moves into a private,
  // deterministic directory derived from the same inode as the C client.
  const name = "sine-" + process.getuid?.() + "-" + privateDirectoryId(root);
  const dir = NodePath.join("/private/tmp", name);
  if (!NodeFS.lstatSync(dir, { throwIfNoEntry: false })) NodeFS.mkdirSync(dir, { mode: 0o700 });
  privateDirectoryId(dir);
  return NodePath.join(dir, "sine.sock");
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
    return new Promise<void>((resolve, reject) => {
      need(Buffer.byteLength(this.path) < 104, denied);
      const fail = () => reject(localError(denied));
      const bind = () => {
        this.server.once("error", fail);
        this.server.listen(this.path, () => {
          try {
            NodeFS.chmodSync(this.path, 0o600);
            const st = NodeFS.lstatSync(this.path);
            need(
              st.isSocket() && st.uid === process.getuid?.() && (st.mode & 0o777) === 0o600,
              denied,
            );
            this.clearStale();
            this.server.off("error", fail);
            resolve();
          } catch {
            this.close();
            fail();
          }
        });
      };
      const st = NodeFS.lstatSync(this.path, { throwIfNoEntry: false });
      if (!st) {
        bind();
        return;
      }
      need(st.isSocket() && st.uid === process.getuid?.(), invalid);
      const probe = NodeNet.createConnection(this.path);
      probe.once("connect", () => {
        probe.destroy();
        fail();
      });
      probe.once("error", (error) => {
        try {
          need(
            "code" in error &&
              error.code === "ECONNREFUSED" &&
              NodeFS.lstatSync(this.path).ino === st.ino,
            invalid,
          );
          NodeFS.unlinkSync(this.path);
          bind();
        } catch {
          fail();
        }
      });
    });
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
    try {
      const peer = NodeChildProcess.spawn(this.tool, ["--peer"], {
        stdio: [socket, "pipe", "ignore"],
        env: {},
        timeout: 1200,
      });
      let uid = "";
      peer.stdout.on("data", (chunk) => (uid += String(chunk)));
      peer.on("error", () => socket.destroy());
      peer.on("close", (code) => {
        if (code !== 0 || socket.destroyed) {
          socket.destroy();
          return;
        }
        try {
          checkUid(uid);
          socket.resume();
        } catch {
          socket.destroy();
        }
      });
    } catch {
      socket.destroy();
      return;
    }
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
    if (this.server.listening)
      this.server.close(() => {
        const dir = NodePath.dirname(this.path);
        if (dir !== this.e.s.root)
          try {
            privateDirectoryId(dir);
            NodeFS.rmdirSync(dir);
          } catch {
            /* An overlapping listener or a retained file owns the directory. */
          }
      });
    for (const socket of this.sockets) socket.destroy();
    for (const id of this.grants.keys())
      try {
        this.revoke(id);
      } catch {
        /* Revoked in memory; do not touch a substituted file. */
      }
  }
}
