// This zero-dependency bootstrap is launched via a private pipe by the Mac app.
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeReadline from "node:readline";
import * as NodeNet from "node:net";
import { base, live, localPort, origin, root, session, start, stopChild } from "../start.mjs";
import { identityFor, probeRuntime } from "./runtime.mjs";
import { Workspace } from "./native/workspace.mjs";
import {
  installResident,
  stopResident,
  connectionPlan,
  residentStatus,
} from "./native/resident.mjs";
import { guardNetwork, guardSettings } from "./native/networkPolicy.mjs";
import { need, safeIssue } from "./native/store.mjs";

function inUse(port, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(value);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.setTimeout(1500, () => finish(true));
    socket.once("connect", () => finish(true));
    socket.once("error", (error) => finish(error.code !== "ECONNREFUSED"));
  });
}

const startupReasons = new Set([
  "本机端口正被使用。请核对已打开的工作台。",
  "服务未就绪",
  "本机版本不符。请打开「工作台 → 应用体检与升级」查看详情。",
  "无法连接本机工作台，请重试。",
  "未找到开发工具或应用资源。请检查 Codex、Antigravity 和应用安装。",
]);
const missingToolReason = "未找到开发工具或应用资源。请检查 Codex、Antigravity 和应用安装。";
const startupTimeoutReason = "本机服务连接超时，请重试。";

export function safeStartupError(error) {
  const message = typeof error?.message === "string" ? error.message : "";
  if (startupReasons.has(message)) return message;
  if (message.startsWith("找不到 ")) return missingToolReason;
  if (message === "本机服务启动超时" || message.startsWith("本机服务没有"))
    return startupTimeoutReason;
  return safeIssue(error);
}

export function nextProbeState({ failures = 0, ready = false }, isLive) {
  if (isLive) {
    return {
      failures: 0,
      action: ready ? "none" : "connect",
    };
  }
  const nextFailures = failures + 1;
  if (!ready) {
    return {
      failures: nextFailures,
      action: nextFailures >= 2 ? "connect" : "none",
    };
  }
  if (nextFailures === 1) return { failures: 1, action: "none" };
  if (nextFailures === 2) return { failures: 2, action: "lost_and_connect" };
  return { failures: nextFailures, action: "connect" };
}

const displayEvents = new Set([
  "state",
  // Native clients consume the track delta and approval card together in
  // botInbox. Keep the RFC display aliases subject to the same repair.
  "trackDelta",
  "approvalCard",
  "botInbox",
  "botResult",
  "botPreview",
  "historyIndex",
  "historyRecord",
  "oldDraft",
  "context",
  "memory",
  "preview",
  "notice",
  "issue",
]);

// JSON.stringify escapes unpaired UTF-16 units that Foundation rejects. Repair only
// read-only display packets without changing execution, authorization, or write payloads.
// Skip escaped backslashes so literal text such as "\\ud800" round-trips unchanged.
export function desktopPacket(packet) {
  const wire = JSON.stringify(packet);
  if (
    !wire ||
    !packet ||
    packet.type !== "desktop" ||
    !displayEvents.has(packet.event) ||
    !wire.includes("\\ud")
  )
    return wire;
  return wire.replace(/\\\\|\\ud[89a-f][0-9a-f]{2}/gu, (part) =>
    part.length === 2 ? part : "\uFFFD",
  );
}

export async function serveDesktop(home = base, port = localPort, binaries = {}) {
  if (process.stdout.isTTY || process.stdin.isTTY) throw new Error("请从应用启动。");
  const shutdown = new AbortController();
  const { signal } = shutdown;
  let owned,
    desktop,
    watch,
    closingPromise,
    connectQueue = Promise.resolve(),
    activeChildStop = Promise.resolve(),
    epoch = 0,
    closing = false,
    starting = false,
    switching = false,
    watching = false,
    failures = 0,
    ready = false;
  const out = (event) => {
    if (!closing && !signal.aborted && !process.stdout.destroyed && process.stdout.writable) {
      process.stdout.write(desktopPacket(event) + "\n");
    }
  };
  const onComputer = (event) => {
    if (!closing && !signal.aborted) out(event);
  };
  const onSpawn = (child) => {
    owned = child;
    if (closing || signal.aborted) {
      activeChildStop = Promise.all([activeChildStop, stopChild(child)]).then(() => undefined);
    }
  };
  const inbox = NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const finish = () => {
    if (closingPromise) return closingPromise;
    closing = true;
    epoch += 1;
    if (watch) {
      clearInterval(watch);
      watch = undefined;
    }
    shutdown.abort();
    inbox.close();
    process.stdin.destroy();
    const closingDesktop = desktop;
    desktop = undefined;
    ready = false;
    const closingChild = owned;
    closingPromise = (async () => {
      try {
        await closingDesktop?.close();
      } catch {
        /* Ignore close errors during shutdown. */
      }
      await stopChild(closingChild);
      await activeChildStop;
      if (owned && owned !== closingChild) await stopChild(owned);
    })();
    return closingPromise;
  };
  inbox.on("line", (line) => {
    if (closing || signal.aborted || line.length > 16_000_000) return;
    try {
      const reply = JSON.parse(line);
      if (reply?.type === "computerReply" && owned?.connected) owned.send(reply, () => undefined);
      if (reply?.type === "native") {
        // Only a refresh can request an early probe. Do not queue actions across a disconnect.
        if (!ready && reply.action?.op === "refresh") void connect("refresh");
        else if (ready && desktop?.loaded && !desktop.closed) {
          if (desktop.waitingForHello && reply.action?.op !== "hello") return;
          void desktop.receive(reply.action);
        }
      }
    } catch {
      /* A closed desktop never grants a pending request. */
    }
  });
  const handleClose = () => {
    void finish();
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, handleClose);
  process.stdin.once("end", handleClose);
  process.stdin.once("error", handleClose);
  process.stdout.once("error", handleClose);
  function lost(forEpoch = epoch, forDesktop = desktop) {
    if (
      closing ||
      signal.aborted ||
      forEpoch !== epoch ||
      !forDesktop ||
      forDesktop !== desktop ||
      forDesktop.closed
    )
      return;
    epoch += 1;
    desktop = undefined;
    ready = false;
    failures = Math.max(failures, 1);
    try {
      Promise.resolve(forDesktop.close()).catch(() => undefined);
    } catch {
      /* Ignore close errors from an old desktop epoch. */
    }
    out({ type: "lost" });
  }
  function connect(mode = "auto") {
    const reattachOnly = mode === "refresh";
    if (closing || starting) return connectQueue;
    const run = async () => {
      if (closing || starting || (reattachOnly && ready)) return;
      starting = true;
      let myEpoch = epoch;
      const abortedOrClosed = () => closing || signal.aborted;
      const isStale = () => abortedOrClosed() || myEpoch !== epoch;
      try {
        guardNetwork([], process.env);
        guardSettings(home);
        const { loaded: attached, repair } = await connectionPlan(home, port);
        if (repair && !attached && !owned?.connected)
          need(!(await live(port, signal)), "常驻服务身份待核对，请先检查登录项。");
        if (attached) {
          for (let i = 0; i < 120 && !isStale() && !(await live(port, signal)); i++)
            await NodeTimersPromises.setTimeout(350, undefined, { signal });
        }
        if (!(await live(port, signal))) {
          need(!attached, "常驻服务暂不可用。");
          // A slow health check is not proof that an owned runtime or its tasks have exited.
          if (isStale() || reattachOnly || owned?.connected) return;
          if (await inUse(port, signal))
            throw new Error("本机端口正被使用。请核对已打开的工作台。");
          if (isStale()) return;
          if (owned) {
            const previousChild = owned;
            owned = undefined;
            await stopChild(previousChild);
            if (isStale()) return;
          }
          need(!residentStatus(home, port).loaded, "登录项已变化，请重新连接。");
          owned = await start(home, port, binaries, onComputer, { onSpawn, signal });
          if (isStale()) {
            if (abortedOrClosed()) await finish();
            return;
          }
        }
        // A browser launcher can own this port. Never pair on the icon alone.
        const liveVersion = await probeRuntime(port, identityFor(root), attached, signal);
        if (isStale()) return;
        if (liveVersion !== "ok")
          throw new Error(
            liveVersion === "unavailable"
              ? "服务未就绪"
              : "本机版本不符。请打开「工作台 → 应用体检与升级」查看详情。",
          );
        if (!ready || !desktop || desktop.closed) {
          myEpoch = ++epoch;
          let link;
          for (let i = 0; i < 5 && !link && !isStale(); i++) {
            try {
              link = await session(home, port, signal);
            } catch (err) {
              if (isStale() || err?.name === "AbortError") break;
              try {
                await NodeTimersPromises.setTimeout(650, undefined, { signal });
              } catch {
                break;
              }
            }
          }
          if (isStale()) return;
          if (!link || !link.startsWith(origin(port) + "/pair#token="))
            throw new Error("无法连接本机工作台，请重试。");
          const { connect: pair, quotaSummary } = await import("./native/rpc.mjs");
          if (isStale()) return;
          let createdDesktop;
          const handleLost = () => lost(myEpoch, createdDesktop);
          const rpc = await pair(link, port, handleLost);
          if (isStale()) {
            await rpc.close();
            return;
          }
          createdDesktop = new Workspace({
            home,
            rpc,
            summary: quotaSummary,
            lost: handleLost,
            emit: (event, data) => {
              if (closing || signal.aborted || myEpoch !== epoch || desktop !== createdDesktop)
                return;
              out({ type: "desktop", event, data });
            },
          });
          createdDesktop.resident = attached;
          createdDesktop.residentRepair = repair;
          createdDesktop.setResident = async (enabled) => {
            need(
              !switching &&
                !isStale() &&
                desktop === createdDesktop &&
                (enabled !== attached || (createdDesktop.residentRepair && !enabled)),
              "服务状态已变化，请重新核对。",
            );
            switching = true;
            try {
              const state = residentStatus(home, port);
              need(
                state.loaded === attached && state.repair === createdDesktop.residentRepair,
                "服务状态已变化，请重新核对。",
              );
              const current = await rpc.request("jobs.getTrackSnapshot");
              need(
                current?.data &&
                  !current.data.jobs.some((job) =>
                    ["running", "queued", "needs_approval", "needs_verification"].includes(
                      job.status,
                    ),
                  ),
                "请先结束任务并处理待核对项，再切换常驻服务。",
              );
              if (enabled) {
                need(owned?.connected, "请先退出外部启动器，再启用常驻服务。");
                await installResident(home, port, async () => {
                  const previous = owned;
                  owned = undefined;
                  await stopChild(previous, 25000);
                });
              } else {
                await stopResident(home, port);
                createdDesktop.residentRepair = false;
              }
            } finally {
              switching = false;
              if (!closing && (!ready || !(await live(port, signal)))) {
                lost(myEpoch, createdDesktop);
                void connect();
              }
            }
          };
          const previousDesktop = desktop;
          desktop = createdDesktop;
          if (previousDesktop && previousDesktop !== createdDesktop) void previousDesktop.close();
          await createdDesktop.open({ waitForHello: true });
          if (isStale()) {
            if (desktop === createdDesktop) desktop = undefined;
            await createdDesktop.close();
            return;
          }
          out({ type: "open", owned: !!owned?.connected });
          ready = true;
        } else {
          out({ type: "restored", owned: !!owned });
        }
        failures = 0;
      } catch (e) {
        if (closing || signal.aborted || e?.name === "AbortError") {
          await finish();
          return;
        }
        if (myEpoch !== epoch) return;
        if (reattachOnly || (mode === "auto" && owned?.connected)) {
          const previous = desktop;
          desktop = undefined;
          ready = false;
          epoch += 1;
          if (previous) await previous.close().catch(() => undefined);
          return;
        }
        out({
          type: "error",
          reason: safeStartupError(e),
        });
        await finish();
      } finally {
        starting = false;
      }
    };
    connectQueue = connectQueue.then(run, run);
    return connectQueue;
  }
  await connect("startup");
  if (closing) {
    await closingPromise;
    return;
  }
  // A separate browser launcher may own the service. Only take over after it exits.
  watch = setInterval(() => {
    if (closing || starting || watching || switching) return;
    watching = true;
    void (async () => {
      try {
        if (closing || starting) return;
        const probeEpoch = epoch;
        const isLive = await live(port, signal);
        if (closing || starting || probeEpoch !== epoch) return;
        const decision = nextProbeState({ failures, ready }, isLive);
        failures = decision.failures;
        if (decision.action === "lost_and_connect") {
          lost(probeEpoch, desktop);
          await connect();
        } else if (decision.action === "connect") {
          await connect();
        }
      } finally {
        watching = false;
      }
    })();
  }, 5500);
  watch.unref();
}
if (import.meta.main) {
  try {
    guardNetwork(process.argv.slice(2), process.env);
    await serveDesktop();
  } catch (error) {
    process.stderr.write(safeStartupError(error) + "\n");
    process.exitCode = 1;
  }
}
