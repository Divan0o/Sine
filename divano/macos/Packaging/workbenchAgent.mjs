// Strict stdio MCP framing and persistent signed-helper relay for the workbench.
// Zero external dependencies; enforces byte caps before parsing and never retries.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

export const MAX_FRAME_BYTES = 64 * 1024;
export const MAX_CHILD_LINE_BYTES = 128 * 1024;
export const MAX_INFLIGHT_REGULAR = 4;
export const MAX_INFLIGHT_WAITS = 1;
export const MAX_INFLIGHT_REQUESTS = MAX_INFLIGHT_REGULAR + MAX_INFLIGHT_WAITS;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const MAX_WAIT_TIMEOUT_MS = 30_000;
const MAX_EXPIRED_IDS = 64;

export const WORKBENCH_ERRORS = Object.freeze({
  OFFLINE: "工作台当前离线或未授权，请打开 Sine 并在设置 → Agent 控制中确认本次连接。",
  INVALID: "无效的工具或参数，请求未发送。",
  BUSY: "当前并发请求已达上限，请稍后再试。",
  TOO_LARGE: "请求超出 64 KiB 限制，未发送。",
  RESPONSE_TOO_LARGE: "返回结果超出 64 KiB 限制。",
  TIMEOUT: "等待工作台响应超时，结果未知，请先查询状态核对，不要盲目重试。",
  FAILED: "工作台拒绝了此请求或当前不可用。",
});

export function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isWaitTool(name) {
  return name === "wait_for_changes" || name === "sine.wait_for_changes";
}

function toolError(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

function errorMessageFor(reason) {
  switch (reason) {
    case "offline":
      return WORKBENCH_ERRORS.OFFLINE;
    case "timeout":
      return WORKBENCH_ERRORS.TIMEOUT;
    case "busy":
      return WORKBENCH_ERRORS.BUSY;
    case "too_large":
      return WORKBENCH_ERRORS.TOO_LARGE;
    case "response_too_large":
      return WORKBENCH_ERRORS.RESPONSE_TOO_LARGE;
    default:
      return WORKBENCH_ERRORS.FAILED;
  }
}

function isValidJsonRpcId(id, allowNull) {
  if (allowNull && id === null) return true;
  if (typeof id === "number") return Number.isSafeInteger(id);
  return typeof id === "string" && id.length > 0 && id.length <= 256;
}

export function isValidJsonRpcMessage(value) {
  if (!isPlainObject(value) || value.jsonrpc !== "2.0") return false;
  const hasMethod = Object.hasOwn(value, "method");
  if (hasMethod) {
    if (typeof value.method !== "string" || value.method.length === 0 || value.method.length > 128)
      return false;
    if (Object.hasOwn(value, "id") && !isValidJsonRpcId(value.id, false)) return false;
    if (
      Object.hasOwn(value, "params") &&
      value.params !== undefined &&
      !isPlainObject(value.params)
    )
      return false;
    return true;
  }
  const hasResult = Object.hasOwn(value, "result");
  const hasError = Object.hasOwn(value, "error");
  if (hasResult === hasError || !Object.hasOwn(value, "id")) return false;
  if (!isValidJsonRpcId(value.id, hasError)) return false;
  if (hasError) {
    const err = value.error;
    if (!isPlainObject(err) || !Number.isSafeInteger(err.code) || typeof err.message !== "string")
      return false;
  }
  return true;
}

export class StrictLineReader {
  #maxBytes;
  #onLine;
  #onOverflow;
  #chunks = [];
  #buffered = 0;
  #discarding = false;
  #stopped = false;

  constructor({ maxBytes, onLine, onOverflow }) {
    this.#maxBytes = maxBytes;
    this.#onLine = onLine;
    this.#onOverflow = onOverflow;
  }

  push(chunk) {
    if (this.#stopped || !chunk || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    while (start < buf.length && !this.#stopped) {
      const nl = buf.indexOf(0x0a, start);
      if (this.#discarding) {
        if (nl === -1) return;
        this.#discarding = false;
        start = nl + 1;
        continue;
      }
      if (nl === -1) {
        const remaining = buf.length - start;
        if (this.#buffered + remaining > this.#maxBytes) {
          this.#clear();
          this.#discarding = true;
          this.#onOverflow();
          return;
        }
        const slice = start === 0 ? buf : buf.subarray(start);
        this.#chunks.push(slice);
        this.#buffered += slice.length;
        return;
      }
      const partLen = nl - start;
      if (this.#buffered + partLen > this.#maxBytes) {
        this.#clear();
        this.#discarding = true;
        this.#onOverflow();
        start = nl + 1;
        this.#discarding = false;
        continue;
      }
      let lineBuf;
      if (this.#chunks.length === 0) {
        lineBuf = buf.subarray(start, nl);
      } else {
        if (partLen > 0) this.#chunks.push(buf.subarray(start, nl));
        lineBuf = Buffer.concat(this.#chunks, this.#buffered + partLen);
        this.#clear();
      }
      if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
        lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
      }
      start = nl + 1;
      if (lineBuf.length > 0) this.#onLine(lineBuf);
    }
  }

  stop() {
    this.#stopped = true;
    this.#clear();
    this.#discarding = false;
  }

  #clear() {
    this.#chunks = [];
    this.#buffered = 0;
  }
}

export class StrictStdioTransport {
  #stdin;
  #stdout;
  #reader;
  #started = false;
  #closed = false;
  onclose = undefined;
  onerror = undefined;
  onmessage = undefined;

  constructor({
    stdin = process.stdin,
    stdout = process.stdout,
    maxFrameBytes = MAX_FRAME_BYTES,
  } = {}) {
    this.#stdin = stdin;
    this.#stdout = stdout;
    this.#reader = new StrictLineReader({
      maxBytes: maxFrameBytes,
      onLine: (lineBuf) => this.#handleLine(lineBuf),
      onOverflow: () => this.#handleOverflow(),
    });
  }

  #onData = (chunk) => {
    this.#reader.push(chunk);
  };

  #onEnd = () => {
    void this.close();
  };

  #onError = () => {
    this.onerror?.(new Error("Input stream error."));
    void this.close();
  };

  #onStdoutError = () => {
    void this.close();
  };

  async start() {
    if (this.#started) throw new Error("StrictStdioTransport already started.");
    this.#started = true;
    this.#stdin.on("data", this.#onData);
    this.#stdin.on("end", this.#onEnd);
    this.#stdin.on("error", this.#onError);
    this.#stdout.on?.("error", this.#onStdoutError);
    this.#stdin.resume?.();
  }

  #handleLine(lineBuf) {
    let parsed;
    try {
      parsed = JSON.parse(lineBuf.toString("utf8"));
    } catch {
      this.onerror?.(new Error("Invalid JSON-RPC message."));
      return;
    }
    if (!isValidJsonRpcMessage(parsed)) {
      this.onerror?.(new Error("Invalid JSON-RPC message."));
      return;
    }
    this.onmessage?.(parsed);
  }

  #handleOverflow() {
    if (this.#closed) return;
    if (!this.#stdout.destroyed && this.#stdout.writable !== false) {
      try {
        this.#stdout.write(
          '{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Input frame exceeds limit."}}\n',
        );
      } catch {
        // Ignore write failures during fail-closed shutdown.
      }
    }
    this.onerror?.(new Error("Input frame exceeds limit."));
    void this.close();
  }

  send(message) {
    return new Promise((resolve, reject) => {
      if (this.#closed || this.#stdout.destroyed || this.#stdout.writable === false) {
        reject(new Error("Transport closed."));
        return;
      }
      let json;
      try {
        json = JSON.stringify(message) + "\n";
      } catch {
        reject(new Error("Failed to serialize JSON-RPC message."));
        return;
      }
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        this.#stdout.removeListener?.("drain", onDrain);
        this.#stdout.removeListener?.("error", onFail);
        this.#stdout.removeListener?.("close", onFail);
        if (err) reject(new Error("Transport write failed."));
        else resolve();
      };
      const onDrain = () => done();
      const onFail = () => done(true);
      try {
        const ok = this.#stdout.write(json, "utf8", (err) => {
          if (err) done(true);
        });
        if (ok) {
          done();
        } else {
          this.#stdout.once("drain", onDrain);
          this.#stdout.once?.("error", onFail);
          this.#stdout.once?.("close", onFail);
        }
      } catch {
        done(true);
      }
    });
  }

  async close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#reader.stop();
    this.#stdin.removeListener?.("data", this.#onData);
    this.#stdin.removeListener?.("end", this.#onEnd);
    this.#stdin.removeListener?.("error", this.#onError);
    this.#stdout.removeListener?.("error", this.#onStdoutError);
    if (this.#stdin.listenerCount?.("data") === 0) {
      this.#stdin.pause?.();
    }
    this.onclose?.();
  }
}

export function parseChildResponse(lineBuf) {
  let msg;
  try {
    msg = JSON.parse(lineBuf.toString("utf8"));
  } catch {
    return null;
  }
  if (!isPlainObject(msg) || Object.getOwnPropertySymbols(msg).length > 0) return null;
  const keys = Object.keys(msg);
  if (typeof msg.id !== "number" || !Number.isSafeInteger(msg.id) || msg.id < 1) return null;
  if (msg.ok === true) {
    if (keys.length !== 3 || !Object.hasOwn(msg, "data")) return null;
    return { id: msg.id, ok: true, data: msg.data };
  }
  if (msg.ok === false) {
    if (keys.length !== 2) return null;
    return { id: msg.id, ok: false };
  }
  return null;
}

export function createWorkbenchClient({
  executable = NodePath.join(NodePath.dirname(process.execPath), "SineAgent"),
  spawn = NodeChildProcess.spawn,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  waitTimeoutMs = MAX_WAIT_TIMEOUT_MS,
  maxChildLineBytes = MAX_CHILD_LINE_BYTES,
  maxRequestBytes = MAX_FRAME_BYTES,
} = {}) {
  let child = null;
  let reader = null;
  let detachChild = null;
  let generation = 0;
  let started = false;
  let closed = false;
  let terminallyClosed = false;
  let nextId = 0;
  const pending = new Map();
  const expiredIds = new Set();

  function createReader(gen) {
    return new StrictLineReader({
      maxBytes: maxChildLineBytes,
      onLine: (lineBuf) => {
        if (gen !== generation || closed) return;
        const response = parseChildResponse(lineBuf);
        if (!response) {
          failConnection(gen, "offline");
          return;
        }
        const entry = pending.get(response.id);
        if (!entry) {
          if (expiredIds.has(response.id)) {
            expiredIds.delete(response.id);
            return;
          }
          failConnection(gen, "offline");
          return;
        }
        pending.delete(response.id);
        clearTimeout(entry.timer);
        if (response.ok) entry.resolve({ ok: true, data: response.data });
        else entry.resolve({ ok: false, reason: "failed" });
      },
      onOverflow: () => failConnection(gen, "offline"),
    });
  }

  function rememberExpired(id) {
    if (expiredIds.size >= MAX_EXPIRED_IDS) {
      const oldest = expiredIds.values().next().value;
      if (oldest !== undefined) expiredIds.delete(oldest);
    }
    expiredIds.add(id);
  }

  function teardownChild(target) {
    try {
      target.stdin?.end?.();
    } catch {
      // Ignore pipe teardown error.
    }
    if (!target.killed) {
      try {
        target.kill?.("SIGTERM");
      } catch {
        // Process may have already exited.
      }
    }
  }

  function failConnection(gen, reason = "offline") {
    if (gen !== generation) return;
    failClosed(reason);
  }

  function failClosed(reason = "offline", terminal = false) {
    if (terminal) terminallyClosed = true;
    if (closed) return;
    closed = true;
    generation += 1;
    const activeReader = reader;
    reader = null;
    activeReader?.stop();
    const entries = Array.from(pending.values());
    pending.clear();
    expiredIds.clear();
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.resolve({ ok: false, reason });
    }
    const activeDetach = detachChild;
    detachChild = null;
    activeDetach?.();
    const activeChild = child;
    child = null;
    if (activeChild) teardownChild(activeChild);
  }

  function ensureStarted() {
    if (terminallyClosed) return false;
    if (started && !closed) return child !== null;
    const gen = generation + 1;
    generation = gen;
    started = true;
    closed = false;
    const activeReader = createReader(gen);
    reader = activeReader;
    try {
      const spawned = spawn(executable, [], {
        env: {},
        stdio: ["pipe", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
      if (!spawned || !spawned.stdin || !spawned.stdout) {
        if (spawned) teardownChild(spawned);
        failConnection(gen, "offline");
        return false;
      }
      if (gen !== generation || closed || terminallyClosed) {
        teardownChild(spawned);
        activeReader.stop();
        return false;
      }
      child = spawned;
      const onError = () => failConnection(gen, "offline");
      const onClose = () => failConnection(gen, "offline");
      const onExit = () => failConnection(gen, "offline");
      const onStdinError = () => failConnection(gen, "offline");
      const onStdoutError = () => failConnection(gen, "offline");
      const onStdoutData = (chunk) => {
        if (gen !== generation || closed) return;
        activeReader.push(chunk);
      };
      const onStdoutEnd = () => failConnection(gen, "offline");
      spawned.on("error", onError);
      spawned.on("close", onClose);
      spawned.on("exit", onExit);
      spawned.stdin.on("error", onStdinError);
      spawned.stdout.on("error", onStdoutError);
      spawned.stdout.on("data", onStdoutData);
      spawned.stdout.on("end", onStdoutEnd);
      detachChild = () => {
        spawned.removeListener?.("close", onClose);
        spawned.removeListener?.("exit", onExit);
        spawned.stdout?.removeListener?.("data", onStdoutData);
        spawned.stdout?.removeListener?.("end", onStdoutEnd);
      };
      return true;
    } catch {
      failConnection(gen, "offline");
      return false;
    }
  }

  function call(tool, args) {
    if (terminallyClosed) {
      return Promise.resolve({ ok: false, reason: "offline" });
    }
    if (closed && tool !== "sine.status") {
      return Promise.resolve({ ok: false, reason: "offline" });
    }
    if (!closed && started && pending.size >= MAX_INFLIGHT_REQUESTS) {
      return Promise.resolve({ ok: false, reason: "busy" });
    }
    if (nextId >= Number.MAX_SAFE_INTEGER) {
      failClosed("offline", true);
      return Promise.resolve({ ok: false, reason: "offline" });
    }
    const id = nextId + 1;
    let encoded;
    try {
      encoded = JSON.stringify({ id, tool, args }) + "\n";
    } catch {
      return Promise.resolve({ ok: false, reason: "invalid" });
    }
    if (Buffer.byteLength(encoded, "utf8") > maxRequestBytes) {
      return Promise.resolve({ ok: false, reason: "too_large" });
    }
    if (!ensureStarted()) {
      return Promise.resolve({ ok: false, reason: "offline" });
    }
    const gen = generation;
    const activeChild = child;
    if (
      !activeChild ||
      !activeChild.stdin ||
      activeChild.stdin.destroyed ||
      activeChild.stdin.writable === false
    ) {
      failConnection(gen, "offline");
      return Promise.resolve({ ok: false, reason: "offline" });
    }
    if (pending.size >= MAX_INFLIGHT_REQUESTS) {
      return Promise.resolve({ ok: false, reason: "busy" });
    }
    nextId = id;
    const timeoutMs = isWaitTool(tool) ? waitTimeoutMs : requestTimeoutMs;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (gen !== generation || !pending.has(id)) return;
        pending.delete(id);
        rememberExpired(id);
        resolve({ ok: false, reason: "timeout" });
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, timer });
      try {
        activeChild.stdin.write(encoded, "utf8", (err) => {
          if (err) failConnection(gen, "offline");
        });
      } catch {
        failConnection(gen, "offline");
      }
    });
  }

  function close() {
    failClosed("offline", true);
  }

  return {
    call,
    close,
    get isClosed() {
      return closed;
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

export function createWorkbenchCallHandler({ tools, validateTool, invoke }) {
  const toolSet = new Set(
    Array.isArray(tools) ? tools.map((t) => t?.name).filter((n) => typeof n === "string") : [],
  );
  let activeRegular = 0;
  let activeWaits = 0;
  return async (params) => {
    if (!isPlainObject(params) || typeof params.name !== "string" || !toolSet.has(params.name)) {
      return toolError(WORKBENCH_ERRORS.INVALID);
    }
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(args) || Object.getOwnPropertySymbols(args).length > 0) {
      return toolError(WORKBENCH_ERRORS.INVALID);
    }
    let valid = false;
    try {
      valid = typeof validateTool === "function" && validateTool(params.name, args) === true;
    } catch {
      valid = false;
    }
    if (!valid) return toolError(WORKBENCH_ERRORS.INVALID);
    let serialized;
    try {
      serialized = JSON.stringify({ tool: params.name, args });
    } catch {
      return toolError(WORKBENCH_ERRORS.INVALID);
    }
    // Account for {"id":<max safe integer>,...}\n frame overhead.
    if (Buffer.byteLength(serialized, "utf8") + 32 > MAX_FRAME_BYTES) {
      return toolError(WORKBENCH_ERRORS.TOO_LARGE);
    }
    const waiting = isWaitTool(params.name);
    if (waiting ? activeWaits >= MAX_INFLIGHT_WAITS : activeRegular >= MAX_INFLIGHT_REGULAR) {
      return toolError(WORKBENCH_ERRORS.BUSY);
    }
    if (waiting) activeWaits++;
    else activeRegular++;
    try {
      const outcome = await invoke(params.name, args);
      if (!outcome || outcome.ok !== true) {
        return toolError(errorMessageFor(outcome?.reason));
      }
      const text = JSON.stringify(outcome.data);
      if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_FRAME_BYTES) {
        return toolError(WORKBENCH_ERRORS.RESPONSE_TOO_LARGE);
      }
      return isPlainObject(outcome.data)
        ? { content: [{ type: "text", text }], structuredContent: outcome.data }
        : { content: [{ type: "text", text }] };
    } catch {
      return toolError(WORKBENCH_ERRORS.OFFLINE);
    } finally {
      if (waiting) activeWaits--;
      else activeRegular--;
    }
  };
}
