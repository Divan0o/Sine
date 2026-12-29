import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";
import { dispatchCode } from "../apps/sine/src/bot/codeJob.ts";
import { BotEngine } from "../apps/sine/src/bot/orchestrator.ts";
import { decide } from "../apps/sine/src/bot/approvals.ts";
import { actionsFor, jobFor } from "../apps/sine/src/bot/domain.ts";
import { nativeExchange } from "../apps/sine/src/bot/files.ts";

const settings = { name: "示例", slug: "demo", model: "test", provider: "codex", files: true };
const receipt = { id: "offline", outcome: "success", reply: "已完成" };
let native;
NodeTest.before(() => {
  native = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "sine-io-"));
  NodeChildProcess.execFileSync("/usr/bin/clang", [
    "-Wall",
    "-Wextra",
    "-Werror",
    "divano/macos/Packaging/AtomicRename.c",
    "-o",
    NodePath.join(native, "SineRename"),
  ]);
});
NodeTest.after(() => {
  if (native) NodeFS.rmSync(native, { recursive: true, force: true });
});
// Pace the opt-in endurance run independently of the assertions. The normal
// suite executes the same rounds without creating any clocks.
export async function* connectionRounds(minimum, soak) {
  let i = 0;
  if (!soak) {
    while (i < minimum) yield i++;
    return;
  }
  const end = AbortSignal.timeout(30 * 60 * 1000);
  for await (const _ of NodeTimersPromises.setInterval(500)) {
    yield i++;
    if (end.aborted && i >= minimum) return;
  }
}
export function fixtureExchange() {
  return nativeExchange(NodePath.join(native, "SineRename"));
}
// Opt-in measurements only. The regression assertion uses SQL counts, not timings.
export function triggerSampleTime() {
  return process.env.SINE_TRIGGER_BENCH === "1" ? performance.now() : 0;
}

export async function measureCleanupPreview(preview) {
  global.gc?.();
  const before = process.memoryUsage();
  const start = performance.now();
  const nextTurn = NodeTimersPromises.scheduler.yield().then(() => performance.now() - start);
  const result = preview();
  const ms = performance.now() - start;
  const used = process.memoryUsage();
  const delay = await nextTurn;
  global.gc?.();
  console.log(
    JSON.stringify({
      count: result.plan.items.length,
      queries: result.queries,
      ms,
      delay,
      rssDelta: used.rss - before.rss,
      heapDelta: used.heapUsed - before.heapUsed,
      afterGc: process.memoryUsage().heapUsed,
      wire: Buffer.byteLength(JSON.stringify(result.plan)),
    }),
  );
  return result;
}
function fixture(t, cliHome = false) {
  const root = NodeFS.mkdtempSync(
    NodePath.join(
      cliHome ? "/private/tmp" : NodeFS.realpathSync(NodeOS.tmpdir()),
      cliHome === "long" ? "中文目录".repeat(8) : "sine-bot-",
    ),
  );
  const home = cliHome ? NodePath.join(root, "Library/Application Support/Divano Desk T3") : root;
  if (cliHome) NodeFS.mkdirSync(home, { recursive: true, mode: 0o700 });
  const f = {
    home,
    root,
    now: 1700000000000,
    sent: [],
    released: 0,
    prepared: 0,
    binding: { provider_id: "codex", model_id: "test", account_stamp: "A", connection_stamp: "C" },
    receipt,
  };
  const provider = {
    binding: () => f.binding,
    prepare: () => {
      f.prepared++;
      return {
        release: () => f.released++,
        send: async (a) => {
          f.sent.push(a.external_idem_key);
          return f.receipt;
        },
      };
    },
  };
  const open = () => {
    const engine = new BotEngine(home, provider, () => f.now);
    engine.exchangeMemory = fixtureExchange();
    return engine;
  };
  let e = open();
  t.after(() => {
    e.close();
    NodeFS.rmSync(root, { recursive: true, force: true });
  });
  const botId = e.configure(settings);
  const input = { botId, prompt: "离线测试", key: NodeCrypto.randomUUID() };
  return Object.assign(f, {
    botId,
    input,
    provider,
    engine: () => e,
    run: () => e.dispatch(input),
    ticket: () => e.snapshot().tickets[0],
    approval: () => {
      const t = f.ticket();
      return { ticketId: t.id, token: t.token, decision: "approve" };
    },
    approve: () => decide(e.s, provider, f.approval(), e.clock),
    restart: async () => {
      const projects = e.projects;
      e.close();
      e = open();
      e.projects = projects;
      e.recover();
      await Promise.all(e.active.values());
    },
    job: (id) => jobFor(e.s, id),
    action: (id) => actionsFor(e.s, id)[0],
  });
}

function plan(f, overrides = {}) {
  return {
    botId: f.botId,
    generation: 1,
    name: "日报",
    enabled: true,
    trigger_type: "cron",
    expression: "* * * * *",
    timezone: "Asia/Shanghai",
    missed_run_policy: "coalesce",
    prompt: "整理摘要",
    ...overrides,
  };
}

function approveLive(e, id) {
  const ticket = e.snapshot().tickets.find((row) => row.jobId === id);
  NodeAssert.ok(ticket);
  e.decide({ ticketId: ticket.id, token: ticket.token, decision: "approve" });
  return e.active.get(id);
}

export { approveLive, fixture, native, plan, receipt, settings };

export function project(f, seed) {
  const e = f.engine();
  // A random basename can resemble a sensitive identifier in a merge preview.
  const repo = NodePath.join(NodeFS.mkdtempSync(NodePath.join(f.home, "repo-")), "fixture");
  NodeFS.mkdirSync(repo, { mode: 0o700 });
  const git = (cwd, ...args) =>
    NodeChildProcess.execFileSync(
      "/usr/bin/git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Offline",
        "-c",
        "user.email=offline@localhost.invalid",
        ...args,
      ],
      {
        cwd,
        env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null" },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
  git(repo, "init", "-b", "main");
  NodeFS.writeFileSync(
    NodePath.join(repo, "build.mjs"),
    'import fs from "node:fs";fs.writeFileSync("answer.txt","new\\n")',
  );
  NodeFS.writeFileSync(NodePath.join(repo, "answer.txt"), "old\n");
  seed?.(repo);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "fixture");
  const head = git(repo, "rev-parse", "HEAD").trim();
  e.projects = {
    resolve: async (root) => ({ root, head, branch: "main" }),
    baseline: async (cwd) => NodeAssert.equal(git(cwd, "rev-parse", "HEAD").trim(), head),
    snapshot: async (cwd) => git(cwd, "diff", "HEAD"),
  };
  const start = async () => {
    const id = dispatchCode(e, {
      botId: f.botId,
      repo,
      key: NodeCrypto.randomUUID(),
      check: "build",
    });
    await e.active.get(id);
    return id;
  };
  return {
    start,
    git: (...args) => git(repo, ...args),
    head,
    repo,
    read: () => NodeFS.readFileSync(NodePath.join(repo, "answer.txt"), "utf8"),
  };
}

// Exercise the desktop handler layer with a disposable store. Resolve Effect in
// the daemon's package so the host and workspace do not need separate versions.
export async function botRpcFixture(engine, onRefresh) {
  const { sdkRequire } = await import("./macos/Packaging/bundle-agent.mjs");
  const sdk = sdkRequire(NodePath.resolve(import.meta.dirname, ".."));
  const Effect = await import(sdk.resolve("effect/Effect"));
  const { SineBotRpcGroup } = await import("../packages/contracts/src/sineBot.ts");
  const { botHandlers } = await import("../apps/sine/src/bot/rpc.ts");
  const refresh = Effect.sync(onRefresh);
  return (method, input, session, local) =>
    Effect.runPromise(
      SineBotRpcGroup.accessHandler(method).pipe(
        Effect.flatMap((handle) => handle(input, {})),
        Effect.provide(botHandlers({ engine, refresh }, session, local)),
      ),
    );
}
