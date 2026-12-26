// Opt-in macOS transport check. A disposable Codex CLI talks only to a
// local Responses fixture. No installed Sine, account or API key is needed.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeZlib from "node:zlib";
import { codexBinary } from "./start.mjs";
import { approveLive, fixture } from "./bot-fixture.mjs";
import { lesson, modelRequest, response } from "./harness-fixture.mjs";
import { startTrial } from "../apps/sine/src/bot/harness.ts";
import { getTrial } from "../apps/sine/src/bot/projections.ts";
import { stageText } from "../apps/sine/src/bot/provider.ts";

const marker = "private-fixture-instructions";
const catalog = {
  models: [
    {
      slug: "test",
      base_instructions: "Only use the synthetic offline inputs.",
      display_name: "Offline",
      supported_reasoning_levels: [{ effort: "medium", description: "Offline" }],
      default_reasoning_level: "medium",
      shell_type: "shell_command",
      visibility: "list",
      supported_in_api: true,
      priority: 1,
      support_verbosity: false,
      truncation_policy: { mode: "tokens", limit: 10000 },
      context_window: 100000,
      experimental_supported_tools: [],
      input_modalities: ["text", "image"],
    },
  ],
};

function isolatedCli(root, port, key) {
  const node = NodeFS.realpathSync(process.execPath);
  const bin = NodeFS.realpathSync(codexBinary());
  NodeAssert.ok(bin.endsWith("/@openai/codex/bin/codex.js"));
  const home = NodeOS.homedir();
  const config = NodePath.join(root, "config");
  NodeFS.mkdirSync(NodePath.join(config, "skills", "private"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(config, "skills/private/SKILL.md"),
    "---\nname: private\ndescription: " + marker + "\n---\n" + marker,
  );
  NodeFS.writeFileSync(NodePath.join(root, "AGENTS.md"), marker);
  const models = NodePath.join(root, "models.json");
  NodeFS.writeFileSync(models, JSON.stringify(catalog));
  const url = "http://127.0.0.1:" + port + "/v1";
  const tmp = NodePath.join(root, "temp");
  NodeFS.mkdirSync(tmp);
  const env = {
    HOME: root,
    CODEX_HOME: config,
    TMPDIR: tmp,
    LANG: "en_US.UTF-8",
    PATH: NodePath.dirname(node) + ":/usr/bin:/bin",
    CODEX_API_KEY: key,
    OPENAI_API_KEY: key,
    OPENAI_BASE_URL: url,
    HTTP_PROXY: "http://127.0.0.1:" + port,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  };
  // The Node loader needs to stat parent components of the two pinned executables.
  const parents = new Set();
  for (const input of [node, bin]) {
    let dir = NodePath.dirname(input);
    while (dir === home || dir.startsWith(home + "/")) {
      parents.add(dir);
      dir = NodePath.dirname(dir);
    }
  }
  const rules = [
    "(version 1)(allow default)(deny network*)",
    '(allow network-outbound (remote ip "localhost:' + port + '"))',
    "(deny file-read* (subpath " + JSON.stringify(home) + "))",
    ...[...parents].map((p) => "(allow file-read-metadata (literal " + JSON.stringify(p) + "))"),
    "(allow file-read* (subpath " +
      JSON.stringify(NodePath.resolve(bin, "../../..")) +
      ")(literal " +
      JSON.stringify(node) +
      "))",
    "(deny file-write*)(allow file-write* (subpath " +
      JSON.stringify(root) +
      ')(literal "/dev/null"))',
  ].join("\n");
  const cli = NodePath.join(root, "text-fixture");
  const fixed = ["sandbox-exec", "-p", rules, node, bin];
  const settings = [
    "-c",
    "model_catalog_json=" + JSON.stringify(models),
    "-c",
    "model_providers.sine_openai_once.base_url=" + JSON.stringify(url),
  ];
  const body = [
    "#!/usr/bin/env node",
    "const args=process.argv.slice(2);",
    "args.splice(-1,0,..." + JSON.stringify(settings) + ");",
    'process.execve("/usr/bin/sandbox-exec",' +
      JSON.stringify(fixed) +
      ".concat(args)," +
      JSON.stringify(env) +
      ");",
  ];
  NodeFS.writeFileSync(cli, body.join("\n") + "\n", { mode: 0o700 });
  return cli;
}

function reply(res, text) {
  const item = {
    type: "message",
    id: "msg_offline",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const start = {
    id: "resp_offline",
    object: "response",
    model: "test",
    created_at: 1,
    status: "in_progress",
    output: [],
  };
  const events = [
    { type: "response.created", response: start },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, content: [], status: "in_progress" },
    },
    {
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        ...start,
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(
    events
      .map(
        (event, sequence_number) =>
          "event: " +
          event.type +
          "\ndata: " +
          JSON.stringify({ ...event, sequence_number }) +
          "\n\n",
      )
      .join(""),
  );
}

for (const fault of ["none", "disconnect", "truncated", "503"]) {
  NodeTest.test("offline Codex transport · " + fault, { timeout: 30000 }, async (t) => {
    const f = fixture(t),
      e = f.engine();
    const key = NodeCrypto.randomUUID();
    const prompts = new Set();
    const received = [];
    const server = NodeHttp.createServer(async (req, res) => {
      if (
        req.method !== "POST" ||
        req.url !== "/v1/responses" ||
        req.headers.authorization !== "Bearer " + key
      ) {
        res.writeHead(403).end();
        return;
      }
      const chunks = [];
      for await (const part of req) chunks.push(part);
      const buffer = Buffer.concat(chunks);
      const raw =
        req.headers["content-encoding"] === "zstd" ? NodeZlib.zstdDecompressSync(buffer) : buffer;
      const request = JSON.parse(raw.toString());
      NodeAssert.equal(request.model, "test");
      NodeAssert.deepEqual(request.tools, []);
      for (const forbidden of [
        key,
        marker,
        f.root,
        NodeOS.homedir(),
        "<environment_context>",
        "<skills_instructions>",
        "<apps_instructions>",
        "decision_token",
      ])
        NodeAssert.ok(!raw.includes(forbidden));
      const last = request.input.at(-1).content.at(-1).text;
      NodeAssert.ok(prompts.delete(last), "each approved input is sent at most once");
      const data = last.startsWith("{") ? JSON.parse(last) : null;
      received.push(data?.phase ?? "ordinary");
      if (fault === "disconnect") return req.socket.destroy();
      if (fault === "503") return res.writeHead(503).end();
      if (fault === "truncated") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(
          'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_offline","status":"in_progress","output":[]}}\n\n',
        );
      }
      if (!data) NodeAssert.ok(last.includes(lesson));
      const answer = data ? response(data) : "已复用经验";
      reply(res, typeof answer === "string" ? answer : JSON.stringify(answer));
    });
    let upgrades = 0;
    server.on("upgrade", (_, socket) => {
      upgrades++;
      socket.destroy();
    });
    await new Promise((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const cli = isolatedCli(f.root, server.address().port, key);
    f.provider.prepare = (job) => {
      NodeAssert.ok(!prompts.has(job.input_prompt));
      prompts.add(job.input_prompt);
      return stageText(cli, job);
    };
    const id = startTrial(e, modelRequest(f)),
      root = getTrial(e.s, id).rootJobId;
    NodeAssert.equal(prompts.size, 0);
    NodeAssert.equal(received.length, 0);
    await approveLive(e, root);
    NodeAssert.equal(upgrades, 0);
    NodeAssert.equal(prompts.size, 0);
    if (fault === "none") {
      NodeAssert.equal(getTrial(e.s, id).adopted, "domain");
      NodeAssert.equal(f.ticket().kind, "experience.append");
      await approveLive(e, root);
      const ordinary = f.run();
      NodeAssert.equal(received.length, 6);
      await approveLive(e, ordinary);
      NodeAssert.equal(f.job(ordinary).status, "completed");
      NodeAssert.equal(received.at(-1), "ordinary");
      NodeAssert.equal(received.length, 7);
    } else {
      const action = e.s.get("SELECT * FROM action_executions WHERE action_kind='harness.model'");
      NodeAssert.equal(action.status, "outcome_unknown");
      NodeAssert.equal(action.attempt_count, 1);
      NodeAssert.equal(f.job(action.job_id).status, "needs_verification");
      await f.restart();
      NodeAssert.deepEqual(received, ["propose"]);
      NodeAssert.equal(f.ticket(), undefined);
    }
  });
}
