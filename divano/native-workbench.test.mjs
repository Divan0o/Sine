import * as NodeAssert from "node:assert/strict";
import * as NodeHttp from "node:http";
import { live } from "./start.mjs";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeTest from "node:test";
import { botFor } from "../apps/sine/src/bot/domain.ts";
import {
  createBot,
  renameBot,
  sendTurn,
  historyOf,
  reorder,
  editLink,
  setPreferences,
} from "../apps/sine/src/bot/workbench.ts";
import { fixture, approveLive, plan, settings } from "./bot-fixture.mjs";

function turn(f, prompt, previous = "", botId = f.botId) {
  return { botId, generation: 1, prompt, previous, key: NodeCrypto.randomUUID() };
}

function creation(changes = {}) {
  return {
    key: NodeCrypto.randomUUID(),
    name: "整理",
    provider: "codex",
    model: settings.model,
    waveform: "square",
    color: "#7CB4FF",
    ...changes,
  };
}

for (const status of ["empty", "paused", "archived"]) {
  NodeTest.test(
    status + " library survives restarts without implicit Bots or vaults",
    async (t) => {
      const f = fixture(t);
      const { s } = f.engine();
      if (status === "empty") s.run("DELETE FROM bots");
      else s.run("UPDATE bots SET status=?", status);
      const dirs = () =>
        NodeFS.readdirSync(s.root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort();
      const before = dirs();
      f.provider.binding = () => undefined;
      for (let i = 0; i < 2; i++) {
        await f.restart();
        const snapshot = f.engine().trackSnapshot().data;
        NodeAssert.deepEqual(
          snapshot.bots.map((b) => b.status),
          status === "empty" ? [] : [status],
        );
        NodeAssert.deepEqual(snapshot.jobs, []);
        NodeAssert.deepEqual(dirs(), before);
      }
      NodeAssert.throws(() => createBot(f.engine(), creation()));
      NodeAssert.deepEqual(dirs(), before);
      NodeAssert.equal(f.sent.length, 0);
    },
  );
}

NodeTest.test(
  "explicit creation pins a private read-only folder, appearance and idempotent intent across restarts",
  async (t) => {
    const f = fixture(t),
      e = f.engine();
    const request = creation();
    const a = createBot(e, request);
    NodeAssert.equal(createBot(e, request), a);
    for (const changed of [{ name: "另一位" }, { color: "#FA829E" }, { waveform: "noise" }])
      NodeAssert.throws(() => createBot(e, { ...request, ...changed }));
    const original = botFor(e.s, a);
    NodeAssert.equal(original.provider_id, "codex");
    NodeAssert.equal(original.model_id, request.model);
    NodeAssert.equal(original.autonomy_tier, "L0_READONLY");
    NodeAssert.equal(original.auto_trigger_enabled, 0);
    NodeAssert.equal(original.evo_enabled, 0);
    const look = JSON.parse(original.ui_synth_json);
    NodeAssert.equal(look.color, request.color);
    NodeAssert.equal(look.waveform, request.waveform);
    const dir = e.s.vault(original);
    const exact = "🌊".repeat(30);
    renameBot(e, { botId: a, name: exact });
    NodeAssert.equal(botFor(e.s, a).display_name, exact);
    NodeAssert.throws(() => renameBot(e, { botId: a, name: exact + "x" }));
    NodeAssert.throws(() => createBot(e, creation({ name: exact + "x" })));
    renameBot(e, { botId: a, name: request.name });
    NodeAssert.equal(NodeFS.statSync(dir).mode & 0o777, 0o700);
    const root = NodePath.join(f.home, "custom");
    NodeFS.mkdirSync(root, { mode: 0o700 });
    const link = NodePath.join(f.home, "alias");
    NodeFS.symlinkSync(root, link);
    NodeAssert.throws(() => setPreferences(e, { root: link }));
    NodeAssert.throws(() => setPreferences(e, { root: NodePath.dirname(e.s.root) }));
    NodeFS.chmodSync(root, 0o755);
    NodeAssert.throws(() => setPreferences(e, { root }), /隔离目录或文件不安全/u);
    NodeFS.chmodSync(root, 0o700);
    NodeAssert.throws(() => setPreferences(e, { root: dir }));
    setPreferences(e, { root });
    const b = createBot(e, creation({ name: "复核", color: "#C7A1FA", waveform: "noise" }));
    NodeAssert.equal(NodePath.dirname(e.s.vault(botFor(e.s, b))), root);
    const ids = [b, a, f.botId];
    NodeAssert.throws(() => reorder(e, [b, b, a]));
    const expected = e.snapshot().bots.map((row) => row.id);
    NodeAssert.throws(() => reorder(e, ids));
    reorder(e, ids, expected);
    NodeAssert.throws(() => reorder(e, ids, expected));
    NodeAssert.equal(new Set(e.snapshot().bots.map((b) => b.ui_synth_json.color)).size, 3);
    await f.restart();
    const next = f.engine();
    NodeAssert.equal(createBot(next, request), a);
    NodeAssert.deepEqual(
      next.snapshot().bots.map((b) => b.id),
      ids,
    );
    NodeAssert.equal(next.s.vault(botFor(next.s, a)), dir);
    NodeAssert.equal(botFor(next.s, a).auth_generation, 1);
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test("only active drivers can be created, even with a matching provider stub", (t) => {
  const f = fixture(t),
    e = f.engine();
  for (const provider of ["gemini", "custom"]) {
    f.binding = { ...f.binding, provider_id: provider };
    NodeAssert.throws(() => createBot(e, creation({ provider })));
    NodeAssert.throws(() => e.configure({ ...settings, slug: "retired", provider }));
  }
  NodeAssert.equal(e.snapshot().bots.length, 1);
  f.binding = { ...f.binding, provider_id: "antigravity", model_id: "gemini-example" };
  const id = createBot(e, creation({ provider: "antigravity", model: "gemini-example" }));
  NodeAssert.equal(botFor(e.s, id).provider_id, "antigravity");
  NodeAssert.equal(botFor(e.s, id).model_id, "gemini-example");
  NodeAssert.equal(f.sent.length, 0);
});

NodeTest.test(
  "offline rename and appearance preserve the vault, approvals, routines and identity",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    e.routines.upsert(plan(f));
    const id = f.run(),
      ticket = f.ticket();
    const before = botFor(e.s, botId),
      dir = e.s.vault(before);
    const routines = e.routines.list();
    const original = f.provider.binding;
    let probes = 0;
    f.provider.binding = () => {
      probes++;
      return undefined;
    };
    renameBot(e, { botId, name: "离线名字" });
    NodeAssert.equal(botFor(e.s, botId).display_name, "离线名字");
    f.provider.binding = () => {
      probes++;
      return { ...f.binding, account_stamp: "B" };
    };
    renameBot(e, { botId, name: "新名字" });
    e.updateUiSynth({ botId, color: "#7CB4FF", waveform: "square" });
    NodeAssert.equal(probes, 0);
    const after = botFor(e.s, botId);
    NodeAssert.equal(after.display_name, "新名字");
    for (const key of Object.keys(before)) {
      if (!["display_name", "ui_synth_json", "updated_at"].includes(key))
        NodeAssert.equal(after[key], before[key], key);
    }
    NodeAssert.equal(e.s.vault(after), dir);
    NodeAssert.deepEqual(e.routines.list(), routines);
    NodeAssert.equal(f.ticket().id, ticket.id);
    NodeAssert.equal(f.ticket().token, ticket.token);
    NodeAssert.equal(f.job(id).status, "needs_approval");
    f.provider.binding = original;
    await f.restart();
    NodeAssert.equal(f.ticket().id, ticket.id);
    await approveLive(f.engine(), id);
    NodeAssert.equal(f.sent.length, 1);
  },
);

NodeTest.test(
  "generic updates cannot replace identity, accept account drift or change per-turn effort",
  (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    const id = f.run(),
      ticket = f.ticket(),
      before = botFor(e.s, botId);
    NodeAssert.throws(() =>
      e.s.run("UPDATE bots SET provider_id='antigravity' WHERE bot_id=?", botId),
    );
    NodeAssert.throws(() => e.s.run("UPDATE bots SET model_id='another' WHERE bot_id=?", botId));
    for (const [change, binding] of [
      [{ provider: "antigravity" }, { provider_id: "antigravity" }],
      [{ model: "alternate" }, { model_id: "alternate" }],
      [{ thinking_level: "high" }, {}],
      [{ files: false }, { account_stamp: "B" }],
      [{ fanout: 3 }, { connection_stamp: "D" }],
    ]) {
      f.provider.binding = () => ({ ...f.binding, ...binding });
      NodeAssert.throws(() => e.configure({ ...settings, ...change }, botId, 1));
      NodeAssert.deepEqual(botFor(e.s, botId), before);
      NodeAssert.deepEqual(f.ticket(), ticket);
      NodeAssert.equal(f.job(id).status, "needs_approval");
    }
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "a failed insert cleans only its own empty vault, never user files or a replacement",
  (t) => {
    const f = fixture(t),
      { s } = f.engine();
    let mode;
    s.db.function("interfere", (name) => {
      const dir = NodePath.join(s.root, name);
      if (mode === "filled") NodeFS.writeFileSync(NodePath.join(dir, "keep"), "用户文件");
      if (mode === "replaced") {
        NodeFS.renameSync(dir, dir + ".moved");
        NodeFS.mkdirSync(dir, { mode: 0o700 });
      }
      return 0;
    });
    s.db.exec(`CREATE TEMP TRIGGER forced BEFORE INSERT ON bots BEGIN
    SELECT interfere(NEW.vault_dir_rel);
    SELECT RAISE(ABORT, 'forced');
  END`);
    for (mode of ["empty", "filled", "replaced"]) {
      NodeAssert.throws(() => f.engine().configure({ ...settings, slug: mode }));
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(s.root, mode)), mode !== "empty");
    }
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(s.root, "filled", "keep"), "utf8"),
      "用户文件",
    );
    NodeAssert.equal(s.get("SELECT count(*) n FROM bots").n, 1);
    s.db.exec("DROP TRIGGER forced");
    for (const slug of ["empty", "filled", "replaced"]) {
      const id = f.engine().configure({ ...settings, slug });
      NodeAssert.equal(botFor(s, id).vault_dir_rel, slug === "empty" ? slug : id);
    }
  },
);

NodeTest.test(
  "missing archived vault permits a safe new root while its own path remains reserved",
  (t) => {
    const f = fixture(t),
      e = f.engine();
    const oldRoot = NodePath.join(f.home, "prior");
    NodeFS.mkdirSync(oldRoot, { mode: 0o700 });
    setPreferences(e, { root: oldRoot });
    const id = createBot(e, creation());
    const old = e.s.vault(botFor(e.s, id));
    e.setStatus({ botId: id, generation: 1, status: "archived" });
    NodeFS.renameSync(old, old + ".moved");
    const root = NodePath.join(f.home, "newroot");
    NodeFS.mkdirSync(root, { mode: 0o700 });
    setPreferences(e, { root });
    NodeAssert.equal(e.s.settings().bots_root, root);
    NodeAssert.equal(NodeFS.existsSync(old), false);
    NodeFS.mkdirSync(old, { mode: 0o700 });
    NodeAssert.throws(() => setPreferences(e, { root: old }));
    NodeAssert.throws(() => e.s.vault(botFor(e.s, id)));
    NodeAssert.equal(e.s.settings().bots_root, root);
    NodeAssert.equal(NodeFS.existsSync(old + ".moved"), true);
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
    NodeAssert.deepEqual(row.connections, [
      { id: a, shortId: "#T-001", input: 1, sourceStatus: "available" },
    ]);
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

NodeTest.test(
  "only explicit reauthentication can change binding and it cannot inherit pending consent",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      botId = f.botId;
    e.routines.upsert(plan(f));
    e.routines.arm({ botId, generation: 1, enabled: true, queued_job_policy: "drain" });
    const pending = f.run(),
      old = f.approval(),
      before = botFor(e.s, botId);
    e.reconnectBot(botId, 1);
    NodeAssert.deepEqual(botFor(e.s, botId), before);
    NodeAssert.equal(f.ticket().id, old.ticketId);
    for (const change of [{ model_id: "another" }, { provider_id: "antigravity" }]) {
      f.provider.binding = () => ({ ...f.binding, ...change });
      NodeAssert.throws(() => e.reconnectBot(botId, 1));
      NodeAssert.deepEqual(botFor(e.s, botId), before);
      NodeAssert.equal(f.ticket().id, old.ticketId);
    }
    f.provider.binding = () => ({
      ...f.binding,
      account_stamp: "new",
      connection_stamp: "new-link",
    });
    NodeAssert.throws(() => e.reconnectBot(botId, 2));
    NodeAssert.equal(f.ticket().id, old.ticketId);
    e.reconnectBot(botId, 1);
    const after = botFor(e.s, botId);
    NodeAssert.equal(after.account_stamp, "new");
    NodeAssert.equal(after.connection_stamp, "new-link");
    NodeAssert.equal(after.auth_generation, 2);
    NodeAssert.equal(after.model_id, before.model_id);
    NodeAssert.equal(after.provider_id, before.provider_id);
    NodeAssert.equal(after.vault_identity, before.vault_identity);
    NodeAssert.equal(after.auto_trigger_enabled, 0);
    NodeAssert.equal(e.routines.list()[0].enabled, false);
    NodeAssert.equal(f.job(pending).status, "cancelled");
    NodeAssert.throws(() => e.decide(old));
    await f.restart();
    NodeAssert.equal(f.ticket(), undefined);
    NodeAssert.throws(() => sendTurn(f.engine(), turn(f, "旧草稿")));
    const fresh = sendTurn(f.engine(), { ...turn(f, "新任务"), generation: 2 });
    NodeAssert.equal(f.job(fresh).status, "needs_approval");
    NodeAssert.equal(f.sent.length, 0);
  },
);

NodeTest.test(
  "an interrupted explicit creation rolls back the intent and retries exactly once",
  async (t) => {
    const f = fixture(t),
      e = f.engine(),
      request = creation();
    const root = NodePath.join(f.home, "custom");
    NodeFS.mkdirSync(root, { mode: 0o700 });
    setPreferences(e, { root });
    const before = e.s.cursor();
    e.s.db.exec(`CREATE TEMP TRIGGER fail_binding BEFORE INSERT ON bot_folders
    BEGIN SELECT RAISE(ABORT,'injected folder failure'); END;`);
    NodeAssert.throws(() => createBot(e, request), /injected folder failure/);
    NodeAssert.deepEqual(e.s.cursor(), before);
    NodeAssert.deepEqual(NodeFS.readdirSync(root), []);
    NodeAssert.equal(e.snapshot().bots.length, 1);
    NodeAssert.equal(e.s.get("SELECT count(*) n FROM bot_creations").n, 0);
    await f.restart();
    const id = createBot(f.engine(), request);
    f.provider.binding = () => undefined;
    NodeAssert.equal(createBot(f.engine(), request), id);
    NodeAssert.equal(f.engine().snapshot().bots.length, 2);
    NodeAssert.equal(NodeFS.readdirSync(root).length, 1);
    NodeAssert.equal(f.engine().s.get("SELECT count(*) n FROM bot_creations").n, 1);
    NodeAssert.equal(f.sent.length, 0);
  },
);
