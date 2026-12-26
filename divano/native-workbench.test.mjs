import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import { live } from "./start.mjs";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { botFor, actionsFor } from "../apps/sine/src/bot/domain.ts";
import { geminiFrames } from "../apps/sine/src/bot/geminiFrames.ts";
import { officialGemini, geminiHealth } from "../apps/sine/src/bot/gemini.ts";
import { stageGeminiText } from "../apps/sine/src/bot/provider.ts";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { checkedTrialProof } from "../apps/sine/src/bot/trialProof.ts";
import {
  quickCreate,
  sendTurn,
  historyOf,
  reorder,
  editLink,
  setPreferences,
  defaultModel,
} from "../apps/sine/src/bot/workbench.ts";
import { fixture, approveLive } from "./bot-fixture.mjs";
import { modelRequest, response } from "./harness-fixture.mjs";

function turn(f, prompt, previous = "", botId = f.botId) {
  return { botId, generation: 1, prompt, previous, key: NodeCrypto.randomUUID() };
}
NodeTest.test(
  "no active Bot creates one Gemini assistant offline, unique colours, private root and durable drag order",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.s.run("UPDATE bots SET status='paused'");
    f.provider.binding = () => undefined;
    const a = quickCreate(e, true);
    NodeAssert.equal(quickCreate(e, true), a);
    const original = botFor(e.s, a);
    NodeAssert.equal(original.provider_id, "gemini");
    NodeAssert.equal(original.autonomy_tier, "L0_READONLY");
    const dir = e.s.vault(original);
    NodeAssert.equal(NodeFS.statSync(dir).mode & 0o777, 0o700);
    const root = NodePath.join(f.home, "custom");
    NodeFS.mkdirSync(root, { mode: 0o700 });
    const link = NodePath.join(f.home, "alias");
    NodeFS.symlinkSync(root, link);
    NodeAssert.throws(() => setPreferences(e, { root: link, binary: "", auth: "login" }));
    setPreferences(e, { root, binary: "", auth: "login" });
    const b = quickCreate(e, false);
    NodeAssert.equal(NodePath.dirname(e.s.vault(botFor(e.s, b))), root);
    const ids = [b, a, f.botId];
    NodeAssert.throws(() => reorder(e, [b, b, a]));
    reorder(e, ids);
    NodeAssert.equal(new Set(e.snapshot().bots.map((b) => b.ui_synth_json.color)).size, 3);
    NodeAssert.equal(f.sent.length, 0);
    await f.restart();
    NodeAssert.deepEqual(
      f
        .engine()
        .snapshot()
        .bots.map((b) => b.id),
      ids,
    );
    NodeAssert.equal(f.engine().s.vault(botFor(f.engine().s, a)), dir);
    NodeAssert.equal(botFor(f.engine().s, a).auth_generation, 1);
  },
);

NodeTest.test(
  "short IDs, linked summaries with fresh consent, cycles across follow-ups, history, removal and restart",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const a = sendTurn(e, turn(f, "发布摘要"));
    NodeAssert.equal(f.sent.length, 0);
    f.receipt = { ...f.receipt, reply: "发布说明已就绪" };
    await approveLive(e, a);
    const b = sendTurn(e, turn(f, "撰写邮件"));
    await approveLive(e, b);
    NodeAssert.throws(() => editLink(e, a, a, false));
    editLink(e, a, b, false);
    NodeAssert.throws(() => editLink(e, b, a, false));
    NodeAssert.throws(() => editLink(e, a, b, false));
    const row = e.snapshot().jobs.find((j) => j.id === b);
    NodeAssert.equal(row.shortId, "#T-002");
    NodeAssert.deepEqual(row.connections, [{ id: a, shortId: "#T-001", input: 1 }]);
    const req = turn(f, "继续", b);
    const c = sendTurn(e, req);
    NodeAssert.equal(sendTurn(e, req), c);
    NodeAssert.equal(f.sent.length, 2);
    NodeAssert.match(f.ticket().prompt, /上游 #T-001 摘要 发布说明已就绪/);
    NodeAssert.equal(f.job(c).status, "needs_approval");
    await approveLive(e, c);
    NodeAssert.throws(() => editLink(e, c, a, false));
    NodeAssert.deepEqual(
      historyOf(e, c).map((x) => x.message),
      ["撰写邮件", "继续"],
    );
    editLink(e, a, b, true);
    const d = sendTurn(e, turn(f, "重新起草", b));
    NodeAssert.doesNotMatch(f.job(d).input_prompt, /上游 #T-/);
    e.s.run("UPDATE job_runs SET summary_md='未经核验' WHERE job_id=?", a);
    NodeAssert.throws(() => editLink(e, a, b, false));
    await f.restart();
    NodeAssert.equal(
      f
        .engine()
        .snapshot()
        .jobs.find((j) => j.id === c).shortId,
      "#T-003",
    );
    NodeAssert.equal(f.sent.length, 3);
  },
);

NodeTest.test(
  "Gemini state machine fails closed on error, tools, second turn, invalid stats and model drift",
  () => {
    const init = { type: "init", session_id: "session", model: defaultModel };
    const delta = { type: "message", role: "assistant", content: "你好", delta: true };
    const end = { type: "result", status: "success" };
    for (const bad of [
      init,
      { type: "tool_use" },
      { type: "error" },
      { ...delta, role: "user" },
      { ...delta, model: "auto" },
      { ...delta, tool_calls: [] },
      { ...end, stats: { tool_calls: 1 } },
      { ...end, stats: { turns: 2 } },
      { ...end, stats: { models: { unexpected: {} } } },
      { ...delta, extra: { toolCall: true } },
    ]) {
      const frames = geminiFrames(defaultModel);
      for (const item of [init, delta, delta]) NodeAssert.ok(frames.accept(JSON.stringify(item)));
      NodeAssert.equal(frames.accept(JSON.stringify(bad)), false);
      NodeAssert.equal(frames.accept(JSON.stringify(end)), false);
      NodeAssert.equal(frames.receipt(), undefined);
    }
  },
);
const key = "syntheticTestKeyNeverPersisted01";
function geminiFixture(t, mode = "ok") {
  const f = fixture(t),
    e = f.engine();
  f.binding = { ...f.binding, provider_id: "gemini", model_id: defaultModel };
  f.botId = quickCreate(e, false);
  const folder = NodePath.join(f.home, "bundle");
  NodeFS.mkdirSync(folder);
  const file = NodePath.join(folder, "gemini.js");
  NodeFS.writeFileSync(NodePath.join(f.home, "package.json"), "{}");
  const ready = Promise.withResolvers();
  const launched = [],
    progress = [];
  f.provider.prepare = (j) => {
    const answer = j.depth === 1 ? response(JSON.parse(j.input_prompt)) : "第一段\n第二段";
    // Each independent sandbox can read only its own synthetic package.
    const dir = NodePath.join(f.home, NodeCrypto.randomUUID(), "bundle");
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(dir, "..", "package.json"), "{}");
    const script = NodePath.join(dir, "gemini.js");
    NodeFS.writeFileSync(
      script,
      [
        'const fs=require("fs"), args=process.argv.slice(2);',
        'const input=fs.readFileSync(0,"utf8"), key=process.env.GEMINI_API_KEY;',
        "if(!key || !input || args.includes(input) || args.some(s=>s.includes(key)) || process.env.OPENAI_API_KEY) process.exit(2);",
        'if(args.slice(0,6).join(" ")!=="--model gemini-3.5-flash --output-format stream-json --approval-mode plan" || args[6]!=="--policy") process.exit(3);',
        'if(!fs.readFileSync(args[7],"utf8").includes("deny") || fs.readFileSync(".gemini/settings.json","utf8").includes(key)) process.exit(4);',
        "const emit=o=>console.log(JSON.stringify(o));",
        'emit({type:"init",session_id:require("crypto").randomUUID(),model:args[1]});',
        'emit({type:"message",role:"user",content:input});',
        mode === "wait"
          ? 'emit({type:"message",role:"assistant",delta:true,content:"等待取消\\n"});setInterval(()=>{},5000);'
          : mode === "ok"
            ? 'emit({type:"message",role:"assistant",delta:true,content:' +
              JSON.stringify(typeof answer === "string" ? answer : JSON.stringify(answer)) +
              '});emit({type:"result",status:"success"});'
            : (mode === "secret"
                ? 'emit({type:"message",role:"assistant",content:key});'
                : "emit({type:" + JSON.stringify(mode) + "});") + "setInterval(()=>{},5000);",
      ].join("\n"),
    );
    const worker = stageGeminiText(script, j, { key }, (v) => {
      progress.push(v);
      ready.resolve(v);
    });
    return {
      release: worker.release,
      send: (a) => {
        launched.push(a.status);
        return worker.send(a);
      },
    };
  };
  NodeFS.writeFileSync(file, "process.exit(0)", { mode: 0o700 });
  return { f, e, file, launched, progress, ready: ready.promise };
}

NodeTest.test(
  "Gemini CLI pin rejects impostors, no dispatch before approval, isolated stdin/stream and receipt",
  async (t) => {
    const { f, e, file, launched, progress } = geminiFixture(t);
    NodeAssert.throws(() => officialGemini(file));
    NodeAssert.equal(geminiHealth({ gemini_path: file, auth_mode: "environment" }).ready, false);
    NodeAssert.throws(() => setPreferences(e, { binary: file, root: "", auth: "environment" }));
    const job = sendTurn(e, turn(f, "只在标准输入中"));
    NodeAssert.equal(f.ticket().provider, "gemini");
    NodeAssert.equal(launched.length, 0);
    NodeAssert.equal(f.action(job), undefined);
    await approveLive(e, job);
    NodeAssert.deepEqual(launched, ["executing"]);
    NodeAssert.equal(f.job(job).summary_md, "第一段\n第二段");
    NodeAssert.ok(progress.includes("第一段"));
    NodeAssert.equal(f.action(job).status, "confirmed_success");
    NodeAssert.equal(JSON.stringify([e.snapshot(), f.action(job)]).includes(key), false);
  },
);
for (const mode of ["tool_use", "error", "secret"])
  NodeTest.test(
    "Gemini rejects " + mode + " immediately and never resends",
    { timeout: 2000 },
    async (t) => {
      const { f, e, launched } = geminiFixture(t, mode);
      const job = sendTurn(e, turn(f, "中断用例"));
      await approveLive(e, job);
      NodeAssert.equal(f.action(job).status, "outcome_unknown");
      NodeAssert.equal(f.job(job).status, "needs_verification");
      NodeAssert.equal(JSON.stringify([e.snapshot(), f.action(job)]).includes(key), false);
      await f.restart();
      NodeAssert.equal(launched.length, 1);
    },
  );
NodeTest.test(
  "built-in Gemini model contrast uses L3 once and verifies five isolated read-only calls",
  async (t) => {
    const { f, e, launched } = geminiFixture(t);
    const id = startTrial(e, modelRequest(f));
    const root = e.s.get("SELECT root_job_id FROM harness_trials WHERE trial_id=?", id).root_job_id;
    NodeAssert.equal(launched.length, 0);
    NodeAssert.match(f.ticket().prompt, /Gemini CLI/);
    await approveLive(e, root);
    await Promise.all(e.active.values());
    NodeAssert.equal(f.job(root).status, "completed");
    NodeAssert.equal(launched.length, 5);
    NodeAssert.ok(checkedTrialProof(e.s, f.job(root)).digest);
    NodeAssert.equal(actionsFor(e.s, root)[0].action_kind, "harness.authorize");
    NodeAssert.equal(f.ticket(), undefined);
  },
);
NodeTest.test("one workbench, no exposed engine switches or permanent rack", () => {
  const source = (name) => NodeFS.readFileSync("divano/macos/" + name + ".swift", "utf8");
  NodeAssert.match(source("SineHome"), /BotStudio\(/);
  NodeAssert.doesNotMatch(
    ["SineHome", "HarnessSheet", "HarnessControls", "BotStudio", "SynthRack", "StudioTrack"]
      .map(source)
      .join("\n"),
    /switchStudio|EvoRack|MasterBus|bots\.setEvoEnabled|classic\(box\)|UNISON|MASTER BUS/,
  );
});

NodeTest.test(
  "cancelling a live Gemini stream terminates the group and never retries the send",
  { timeout: 2000 },
  async (t) => {
    const { f, e, ready, launched } = geminiFixture(t, "wait");
    const job = sendTurn(e, turn(f, "取消测试"));
    const pending = approveLive(e, job);
    NodeAssert.equal(await ready, "等待取消");
    e.cancel(job);
    await pending;
    NodeAssert.equal(f.action(job).status, "outcome_unknown");
    await f.restart();
    NodeAssert.equal(launched.length, 1);
    NodeAssert.equal(f.job(job).status, "needs_verification");
  },
);

NodeTest.test(
  "v3 backfill preserves existing job and pending consent across two upgrades",
  async (t) => {
    const f = fixture(t);
    const job = f.run();
    const ticket = f.ticket();
    f.engine().s.db.exec(
      "DROP TRIGGER assign_task_number;DROP TABLE task_links; DROP TABLE task_numbers;DROP TABLE bot_folders;DROP TABLE workbench_settings;PRAGMA user_version=3",
    );
    for (let i = 0; i < 2; i++) {
      await f.restart();
      NodeAssert.equal(f.engine().s.get("PRAGMA user_version").user_version, 4);
      NodeAssert.equal(f.ticket().id, ticket.id);
      NodeAssert.equal(historyOf(f.engine(), job)[0].shortId, "#T-001");
      NodeAssert.deepEqual(f.engine().s.all("PRAGMA foreign_key_check"), []);
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "a clean library initializes its first Gemini Bot once and keeps the folder after rename",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    e.s.run("DELETE FROM bots");
    f.provider.binding = () => undefined;
    const id = quickCreate(e, true),
      bot = botFor(e.s, id);
    NodeAssert.equal(bot.display_name, "默认助手");
    NodeAssert.equal(quickCreate(e, true), id);
    const dir = e.s.vault(bot);
    e.configure(
      { name: "新名字", slug: bot.slug, files: false, provider: "gemini", model: defaultModel },
      id,
      1,
    );
    NodeAssert.equal(e.s.vault(botFor(e.s, id)), dir);
    NodeAssert.equal(botFor(e.s, id).auth_generation, 1);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "loopback liveness verifies the ECG asset, rejects unrelated icons and redirects",
  async (t) => {
    let kind = "brand";
    const server = NodeHttp.createServer((req, res) => {
      if (req.url === "/desk.svg" && kind === "redirect")
        res.writeHead(302, { Location: "/other" }).end();
      else if (kind === "foreign") res.end('<svg fill="#006047"/>');
      else res.end(NodeFS.readFileSync(new URL("../apps/web/public/desk.svg", import.meta.url)));
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => server.close());
    const { port } = server.address();
    NodeAssert.equal(await live(port), true);
    NodeAssert.equal(await live(port, AbortSignal.abort()), false);
    kind = "foreign";
    NodeAssert.equal(await live(port), false);
    kind = "redirect";
    NodeAssert.equal(await live(port), false);
  },
);
