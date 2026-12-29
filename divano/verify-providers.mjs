import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { withComputerFixture, mockCodexQuota, mockAgyQuota } from "./verify-adapters.mjs";
import { root } from "./start.mjs";

// Simulate the CLI's thread subscriptions and structured goal methods.
function threadReply({ method, id, params }, script, write) {
  const threadId = params?.threadId;
  if (method === "thread/unsubscribe") {
    // The adapter validates the status and waits for a separate close event.
    const loaded = script.subscriptions?.delete(threadId);
    write({ id, result: { status: loaded ? "unsubscribed" : "notLoaded" } });
    if (loaded) write({ jsonrpc: "2.0", method: "thread/closed", params: { threadId } });
    return true;
  }
  const previous = script.goal?.threadId === threadId ? script.goal : null;
  if (method === "thread/goal/get") {
    write({ id, result: { goal: previous } });
    return true;
  }
  if (method === "thread/goal/clear") {
    script.goal = null;
    write({ id, result: { cleared: !!previous } });
    write({ jsonrpc: "2.0", method: "thread/goal/cleared", params: { threadId } });
    return true;
  }
  if (method !== "thread/goal/set") return false;
  const now = Math.floor(Date.now() / 1000);
  const goal = {
    threadId,
    objective: params.objective ?? previous?.objective,
    status: params.status,
    tokensUsed: 120,
    tokenBudget: null,
    timeUsedSeconds: 6,
    createdAt: now,
    updatedAt: now,
  };
  script.goal = goal;
  write({ id, result: { goal } });
  write({ jsonrpc: "2.0", method: "thread/goal/updated", params: { goal, threadId } });
  return true;
}

export function providerFixtures(work, team = false, options = {}) {
  const profile = options.profile ?? "service";
  if (profile !== "service" && profile !== "web") {
    throw new Error("Unknown provider fixture profile: " + String(profile));
  }
  const identityLog =
    profile === "service" && typeof options.identityLog === "string"
      ? options.identityLog
      : undefined;
  const { join } = NodePath;
  const { readFileSync, writeFileSync, chmodSync, mkdirSync } = NodeFS;
  const computerLog = join(work, "computer.log");
  const calls = join(work, "calls.log");
  const fake = join(work, "codex");
  const testAgy = join(work, "agy");
  const trace = join(work, "acp.log");
  {
    const peers = join(root, "apps/server/src/provider/testFixtures");
    const wire = JSON.parse(readFileSync(join(peers, "codexMultiAgentWire.json"), "utf8"));
    const id = wire.rootThreadId;
    const script = join(work, "replay.json");
    writeFileSync(
      script,
      JSON.stringify({
        rootThreadId: id,
        turnIds: [
          wire.responses.turnStart.turn.id,
          ...Array.from({ length: 32 }, () => crypto.randomUUID()),
        ],
        account: { type: "chatgpt", planType: "plus", email: "local@example.invalid" },
        notifications: [
          {
            method: "item/completed",
            params: {
              completedAtMs: Date.now(),
              threadId: id,
              turnId: wire.responses.turnStart.turn.id,
              item: {
                type: "agentMessage",
                id: "example",
                text: "隔离回放已完成",
                phase: "final_answer",
              },
            },
          },
        ],
      }),
    );
    writeFileSync(join(work, "codexMultiAgentWire.json"), JSON.stringify(wire));
    const outline = "## 任务 1\n整理交互清单，交付文本。\n## 任务 2\n核对异常路径，交付表格。";
    const peer = readFileSync(join(peers, "codexCollabMockPeer.mjs"), "utf8")
      .replace(
        'if (method === "thread/start") {',
        'if (method === "thread/start") {script.rootThreadId = crypto.randomUUID();(script.subscriptions ??= new Set()).add(script.rootThreadId);fixture.responses.threadStart.thread.id = script.rootThreadId;fixture.responses.threadStart.thread.sessionId = script.rootThreadId;',
      )
      .replace(
        'if (method === "thread/resume") {',
        'if (method === "thread/resume") {script.rootThreadId = message.params.threadId;(script.subscriptions ??= new Set()).add(script.rootThreadId); fixture.responses.threadStart.thread.id=script.rootThreadId; fixture.responses.threadStart.thread.sessionId=script.rootThreadId;',
      )
      // Count turns across peer restarts when the UI resumes a stored conversation.
      .replace(
        "const turnId = script.turnIds",
        "turnStartCount=NodeFS.readFileSync(" +
          JSON.stringify(calls) +
          ',"utf8").split("turn/start").length-2;const turnId = script.turnIds',
      )
      .replaceAll(
        "params: notification.params",
        'params: {...notification.params,threadId:script.rootThreadId,completedAtMs:Date.now(),turnId:activeTurn.id,item:{...notification.params.item,id:activeTurn.id+"-reply",text:JSON.stringify(message.params.input).includes("尚未分配的任务建议")?' +
          JSON.stringify(outline) +
          ':turnStartCount===1?"隔离回放已完成":"第二轮回放已完成"}}',
      )
      .replace("t3-collab-mock/0.0.0", "codex-cli/0.179.0")
      .replace("requiresOpenaiAuth: false", "requiresOpenaiAuth: true")
      .replace(
        'if (method === "skills/list" || method === "model/list")',
        'if (method === "model/list") { write({ id, result: {data: [{id:"gpt-test",model:"gpt-test",displayName:"Local test",description:"fixture",isDefault:true,hidden:false,supportedReasoningEfforts:["low","medium","high"].map(reasoningEffort=>({reasoningEffort,description:reasoningEffort})),defaultReasoningEffort:"medium",inputModalities:["text"],supportsPersonality:false}],nextCursor:null} }); return; } if (method === "skills/list")',
      )
      .replace(
        "const { id, method } = message;",
        "const { id, method } = message; NodeFS.appendFileSync(" +
          JSON.stringify(calls) +
          ',String(method)+"\\n");if(method==="turn/start")NodeFS.appendFileSync(' +
          JSON.stringify(calls + ".inputs") +
          ',JSON.stringify(message.params.input)+"\\n");',
      );
    const instrumented = peer
      // Stop has two separate events. A JSON-RPC acknowledgement alone is not terminal.
      .replace(
        'if (method === "turn/interrupt") {',
        'if (method === "turn/interrupt" && script.held && script.held.id===message.params.turnId) {const turn=script.held;script.held=null;write({id,result:{}});setTimeout(()=>write({jsonrpc:"2.0",method:"turn/completed",params:{threadId:script.rootThreadId,turn:{...turn,status:"interrupted"}}}),250);return;} if (method === "turn/interrupt") {',
      )
      .replace(
        "for (const notification of script.notifications) {",
        'if(JSON.stringify(message.params.input).includes("fixture-hold-manual")) {script.held=JSON.stringify(message.params.input).includes("fixture-hold-manual-delivered")? {...turn,items:[{id:"fixture-message",type:"userMessage",content:message.params.input}]}:turn;return;} for (const notification of script.notifications) {',
      )
      .replace(
        'if (method === "thread/start") {',
        "if ((" +
          threadReply.toString() +
          ')(message,script,write)) return; if (method === "thread/start") {',
      )
      .replace(
        'if (method === "account/rateLimits/read" && script.failRateLimitsRead) {',
        mockCodexQuota + " if (false) {",
      )
      .replace(
        'if (method === "initialize") {',
        identityLog
          ? 'if (method === "initialize") { { const client = message.params?.clientInfo; NodeFS.appendFileSync(' +
              JSON.stringify(identityLog) +
              ', JSON.stringify({ provider: "codex", name: typeof client?.name === "string" ? client.name : null, title: typeof client?.title === "string" ? client.title : null, version: typeof client?.version === "string" ? client.version : null }) + "\\n"); }'
          : 'if (method === "initialize") {',
      )
      .replace(
        'if (method === "turn/start") {',
        'if (method === "turn/start") {NodeFS.appendFileSync(' +
          JSON.stringify(calls + ".effort") +
          ',String(message.params.effort)+"\\n");',
      );
    writeFileSync(
      join(work, "peer.mjs"),
      team ? withComputerFixture(instrumented, computerLog, "codex", profile) : instrumented,
    );
    const textPeer = join(work, "harness-fixture.mjs");
    if (options.bot) {
      // Record only the synthetic process count and its reasoning setting.
      const fixture = readFileSync(new URL("./harness-fixture.mjs", import.meta.url), "utf8");
      const recorder = String.raw`import { appendFileSync as record } from "node:fs";
record(${JSON.stringify(calls + ".exec")}, JSON.stringify(process.argv.filter(a => a.startsWith("model_reasoning_effort="))) + "\n");
`;
      const controlled = fixture.replace(
        'const raw = NodeFS.readFileSync(0, "utf8");',
        `$&
        if (raw === "等待确认") {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
          process.exit(1);
        }`,
      );
      if (controlled === fixture) throw new Error("Missing fixture stdin checkpoint");
      writeFileSync(textPeer, recorder + controlled);
    }
    writeFileSync(
      fake,
      "#!/bin/zsh -f\n" +
        (options.bot
          ? `if [[ "$1" == "exec" ]]; then
  print -r -- "$$" > .fixture-pid
  exec "${process.execPath}" "${textPeer}" "$@"
fi
`
          : "") +
        'if [[ "$1" == "--version" ]]; then echo "codex-cli 0.179.0";exit;fi\nexport T3_CODEX_COLLAB_SCRIPT="' +
        script +
        '"\nexec "' +
        process.execPath +
        '" "' +
        work +
        '/peer.mjs"\n',
    );
    chmodSync(fake, 0o700);
    const mocks = join(root, "apps/server/scripts");
    NodeFS.symlinkSync(join(root, "apps/sine/node_modules"), join(work, "node_modules"), "dir");
    NodeFS.copyFileSync(
      join(mocks, "acpMockCancellationState.ts"),
      join(work, "acpMockCancellationState.ts"),
    );
    const acp = readFileSync(join(mocks, "acp-mock-agent.ts"), "utf8")
      .replace('const sessionId = "mock-session-1";', "const sessionId = crypto.randomUUID();")
      .replace(
        "const payload = event.payload;\n              return Effect.sync(() => {",
        identityLog
          ? 'const payload = event.payload;\n              return Effect.sync(() => { try { const msg = JSON.parse(payload); if (msg?.method === "initialize") { const client = msg.params?.clientInfo ?? msg.params?.info; NodeFS.appendFileSync(' +
              JSON.stringify(identityLog) +
              ', JSON.stringify({ provider: "antigravity", name: typeof client?.name === "string" ? client.name : null, title: typeof client?.title === "string" ? client.title : null, version: typeof client?.version === "string" ? client.version : null }) + "\\n", "utf8"); } } catch {}'
          : "const payload = event.payload;\n              return Effect.sync(() => {",
      );
    writeFileSync(
      join(work, "acp-mock-agent.ts"),
      team ? withComputerFixture(acp, computerLog, "antigravity", profile) : acp,
    );
    const profileDir = join(
      work,
      "userdata/providers/antigravity",
      NodeCrypto.createHash("sha256").update("antigravity").digest("hex"),
      "antigravity-acp",
    );
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(join(profileDir, "antigravity-oauth-token"), "fake-fixture");
    writeFileSync(
      testAgy,
      [
        "#!/bin/zsh -f",
        mockAgyQuota(),
        "export T3_ACP_AVAILABLE_COMMANDS=goal T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL=1 T3_ACP_MCP_HTTP=1",
        'if [[ "$1" == "--version" ]]; then echo "1.6.1";exit;fi',
        'if [[ "$2" == "--help" ]]; then exit 0;fi',
        'if [[ "$*" == *"--login"* ]]; then exit 0;fi',
        "export T3_ACP_AGENT_VERSION=1.6.1 T3_ACP_ANTIGRAVITY=1 T3_ACP_EMIT_TOOL_CALLS=" +
          (team ? "0" : "1"),
        'export T3_ACP_REQUEST_LOG_PATH="' + trace + '"',
        'exec "' + process.execPath + '" "' + work + '/acp-mock-agent.ts" "$@"',
      ].join("\n") + "\n",
    );
    chmodSync(testAgy, 0o700);
  }
  return { calls, fake, testAgy, trace };
}
