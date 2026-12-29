import { listenUnixSocket, removeSocketDir, socketPath, verifyPeer } from "./cli.ts";
import { privateDirectoryId } from "./files.ts";
import { localError, need, strictObject, unavailable } from "./guards.ts";
import { NodeFS, NodeNet, NodePath } from "./platform.ts";

export type AgentPeer = {
  request: (tool: string, args: unknown) => Promise<unknown>;
  close: () => void;
};

const SOCKET_NAME = "agent.sock";
const MAX_CLIENTS = 8;
const MAX_CONCURRENCY = 5;
const MAX_FRAME_BYTES = 65536;
const MAX_BUFFER_BYTES = MAX_FRAME_BYTES * (MAX_CONCURRENCY + 1);
const MAX_SESSION_REQUESTS = 16384;
const PEER_TIMEOUT_MS = 1200;
const IDLE_TIMEOUT_MS = 600000;
const FRAME_TIMEOUT_MS = 10000;
const WRITE_TIMEOUT_MS = 10000;
const EMPTY_BUFFER = Buffer.alloc(0);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const REQUEST_KEYS = new Set(["id", "tool", "args"]);

type ParsedRequest = {
  id: number;
  tool: string;
  args: Record<string, unknown>;
};

function toolIdentity(tool: string): string {
  try {
    need(
      typeof tool === "string" &&
        NodePath.isAbsolute(tool) &&
        !/[\x00-\x1f\x7f]/u.test(tool) &&
        NodeFS.realpathSync.native(tool) === tool,
      unavailable,
    );
    const st = NodeFS.lstatSync(tool, { bigint: true });
    need(
      st.isFile() &&
        st.nlink === 1n &&
        (st.mode & 0o6022n) === 0n &&
        (st.mode & 0o100n) !== 0n &&
        (st.uid === 0n || Number(st.uid) === process.getuid?.()),
      unavailable,
    );
    return [st.dev, st.ino, st.size, st.ctimeNs].join("/");
  } catch {
    throw localError(unavailable);
  }
}

function parseRequest(raw: Buffer): ParsedRequest | null {
  if (raw.length === 0 || raw.includes(0x00) || raw.includes(0x0d)) return null;
  let text: string;
  try {
    text = UTF8_DECODER.decode(raw);
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  let record: Record<string, unknown>;
  try {
    record = strictObject(parsed, REQUEST_KEYS);
  } catch {
    return null;
  }
  if (Object.keys(record).length !== 3) return null;
  const { id, tool, args } = record;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return null;
  if (typeof tool !== "string" || tool.length === 0 || /[\x00-\x1f\x7f]/u.test(tool)) return null;
  if (typeof args !== "object" || args === null || Array.isArray(args)) return null;
  if (Object.getPrototypeOf(args) !== Object.prototype) return null;
  return { id, tool, args: args as Record<string, unknown> };
}

function failLine(id: number): string {
  return JSON.stringify({ id, ok: false }) + "\n";
}

function encodeOk(id: number, data: unknown): string {
  try {
    const line = JSON.stringify({ id, ok: true, data: data === undefined ? null : data }) + "\n";
    if (Buffer.byteLength(line, "utf8") <= MAX_FRAME_BYTES) return line;
  } catch {
    /* Never expose raw serialization errors. */
  }
  return failLine(id);
}

export class AgentSocket {
  private readonly root: string;
  private readonly tool: string;
  private readonly connect: (disconnect: () => void) => AgentPeer;
  private readonly server: NodeNet.Server;
  private readonly clients = new Set<() => void>();
  private toolPin: string | undefined;
  private started = false;
  private closed = false;
  readonly path: string;

  constructor(root: string, tool: string, connect: (disconnect: () => void) => AgentPeer) {
    need(
      typeof root === "string" && NodePath.isAbsolute(root) && root !== NodePath.sep,
      unavailable,
    );
    need(
      typeof tool === "string" && NodePath.isAbsolute(tool) && !/[\x00-\x1f\x7f]/u.test(tool),
      unavailable,
    );
    need(typeof connect === "function", unavailable);
    this.root = root;
    this.tool = tool;
    this.connect = connect;
    this.path = socketPath(root, SOCKET_NAME, unavailable);
    this.server = NodeNet.createServer((socket) => this.open(socket));
    this.server.maxConnections = MAX_CLIENTS;
    this.server.on("error", () => this.close());
  }

  async start(): Promise<void> {
    need(!this.closed && !this.started, unavailable);
    this.started = true;
    try {
      privateDirectoryId(this.root);
      need(socketPath(this.root, SOCKET_NAME, unavailable) === this.path, unavailable);
      this.toolPin = toolIdentity(this.tool);
      await listenUnixSocket(
        this.server,
        this.path,
        unavailable,
        undefined,
        () => this.close(),
        unavailable,
      );
      if (this.closed) {
        this.close();
        throw localError(unavailable);
      }
    } catch {
      this.close();
      throw localError(unavailable);
    }
  }

  close(): void {
    this.closed = true;
    if (this.server.listening) {
      this.server.close(() => removeSocketDir(this.path, this.root));
    }
    for (const stop of [...this.clients]) stop();
    this.clients.clear();
  }

  private open(socket: NodeNet.Socket): void {
    if (this.closed || this.clients.size >= MAX_CLIENTS || this.toolPin === undefined) {
      socket.destroy();
      return;
    }

    let clientClosed = false;
    let session: AgentPeer | null = null;
    let cancelPeer: (() => void) | null = null;
    let buffered: Buffer = EMPTY_BUFFER;
    let inFlight = 0;
    let writeBackpressured = false;
    let frameTimer: ReturnType<typeof setTimeout> | null = null;
    let writeTimer: ReturnType<typeof setTimeout> | null = null;
    const seenIds = new Set<number>();

    const clearFrameTimer = () => {
      if (frameTimer) {
        clearTimeout(frameTimer);
        frameTimer = null;
      }
    };

    const clearWriteTimer = () => {
      if (writeTimer) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
    };

    const closeClient = () => {
      if (clientClosed) return;
      clientClosed = true;
      clearFrameTimer();
      clearWriteTimer();
      buffered = EMPTY_BUFFER;
      seenIds.clear();
      this.clients.delete(closeClient);
      const stopPeer = cancelPeer;
      cancelPeer = null;
      stopPeer?.();
      if (!socket.destroyed) socket.destroy();
      if (session) {
        const current = session;
        session = null;
        try {
          current.close();
        } catch {
          /* Ignore peer close errors. */
        }
      }
    };

    this.clients.add(closeClient);
    socket.on("error", closeClient);
    socket.once("end", closeClient);
    socket.once("close", closeClient);
    socket.setTimeout(PEER_TIMEOUT_MS + 1000, closeClient);
    socket.pause();

    try {
      if (toolIdentity(this.tool) !== this.toolPin) {
        closeClient();
        return;
      }
    } catch {
      closeClient();
      return;
    }

    const writeLine = (line: string) => {
      if (clientClosed || this.closed || socket.destroyed) return;
      try {
        const ok = socket.write(line, "utf8");
        if (!ok && !writeBackpressured) {
          writeBackpressured = true;
          socket.pause();
          clearFrameTimer();
          writeTimer = setTimeout(closeClient, WRITE_TIMEOUT_MS);
        }
      } catch {
        closeClient();
      }
    };

    const syncReadState = () => {
      if (clientClosed || this.closed || socket.destroyed) return;
      if (writeBackpressured || inFlight >= MAX_CONCURRENCY) {
        clearFrameTimer();
        socket.pause();
        return;
      }
      if (buffered.length > 0 && !buffered.includes(0x0a)) {
        if (!frameTimer) frameTimer = setTimeout(closeClient, FRAME_TIMEOUT_MS);
      } else {
        clearFrameTimer();
      }
      socket.resume();
    };

    const finishRequest = (line: string) => {
      if (clientClosed || this.closed || socket.destroyed) return;
      inFlight -= 1;
      writeLine(line);
      pump();
    };

    const drainFrames = () => {
      if (!session) return;
      let offset = 0;
      while (!clientClosed && !this.closed && !writeBackpressured && inFlight < MAX_CONCURRENCY) {
        const nl = buffered.indexOf(0x0a, offset);
        if (nl === -1) {
          if (buffered.length - offset >= MAX_FRAME_BYTES) {
            closeClient();
            return;
          }
          break;
        }
        if (nl - offset + 1 > MAX_FRAME_BYTES) {
          closeClient();
          return;
        }
        const req = parseRequest(buffered.subarray(offset, nl));
        offset = nl + 1;
        if (!req || seenIds.has(req.id) || seenIds.size >= MAX_SESSION_REQUESTS) {
          closeClient();
          return;
        }
        seenIds.add(req.id);
        let resultPromise: Promise<unknown>;
        try {
          resultPromise = Promise.resolve(session.request(req.tool, req.args));
        } catch {
          writeLine(failLine(req.id));
          continue;
        }
        inFlight += 1;
        resultPromise.then(
          (data) => finishRequest(encodeOk(req.id, data)),
          () => finishRequest(failLine(req.id)),
        );
      }
      if (offset > 0) {
        buffered =
          offset === buffered.length ? EMPTY_BUFFER : Buffer.from(buffered.subarray(offset));
      }
    };

    const pump = () => {
      if (clientClosed || this.closed || socket.destroyed) return;
      drainFrames();
      syncReadState();
    };

    cancelPeer = verifyPeer(
      this.tool,
      socket,
      () => {
        cancelPeer = null;
        if (clientClosed || this.closed || socket.destroyed) {
          closeClient();
          return;
        }
        try {
          const peer = this.connect(closeClient);
          if (
            typeof peer !== "object" ||
            peer === null ||
            typeof peer.request !== "function" ||
            typeof peer.close !== "function"
          ) {
            closeClient();
            return;
          }
          session = peer;
        } catch {
          closeClient();
          return;
        }
        if (clientClosed || this.closed || socket.destroyed) {
          closeClient();
          return;
        }
        socket.setTimeout(IDLE_TIMEOUT_MS, closeClient);
        socket.on("drain", () => {
          if (!writeBackpressured) return;
          clearWriteTimer();
          writeBackpressured = false;
          pump();
        });
        socket.on("data", (chunk: Buffer | string) => {
          if (clientClosed || this.closed || socket.destroyed) return;
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
          if (buffered.length + bytes.length > MAX_BUFFER_BYTES) {
            closeClient();
            return;
          }
          buffered = buffered.length === 0 ? bytes : Buffer.concat([buffered, bytes]);
          pump();
        });
        syncReadState();
      },
      closeClient,
      PEER_TIMEOUT_MS,
      true,
    );
  }
}
