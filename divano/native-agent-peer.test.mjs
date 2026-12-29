import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { constants, copyFileSync, chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { once } from "node:events";
import { fixture } from "./bot-fixture.mjs";
import { sdkRequire, bundleAgent } from "./macos/Packaging/bundle-agent.mjs";
import { AgentControl } from "../apps/sine/src/bot/agentControl.ts";
import { AgentSocket } from "../apps/sine/src/bot/agentSocket.ts";
import { agentTools } from "./macos/native/agentTools.mjs";

test(
  "real MCP SDK + signed relay + agent.sock with a temporary vault, no desktop activation",
  { timeout: 30000 },
  async (t) => {
    const f = fixture(t, true),
      e = f.engine(),
      base = f.root;
    const control = new AgentControl(e, async () => {});
    const manage = (op, p = {}) =>
      control.manage(op, JSON.stringify(p), new AbortController().signal);
    const binary = join(base, "SineAgent"),
      node = join(base, "node");
    copyFileSync(process.execPath, node, constants.COPYFILE_FICLONE);
    execFileSync("/usr/bin/clang", [
      "-O2",
      "-Werror",
      "-Wall",
      "-Wextra",
      "-framework",
      "Security",
      "-framework",
      "CoreFoundation",
      "-DSINE_TEST_HOME=" + JSON.stringify(base),
      "divano/macos/Packaging/SineAgent.c",
      "-o",
      binary,
    ]);
    chmodSync(binary, 0o700);
    execFileSync(
      "/usr/bin/codesign",
      ["--force", "--sign", "-", "--identifier", "com.divano.desk.mac.agent", binary],
      { stdio: "pipe" },
    );
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", binary]);
    await bundleAgent(process.cwd(), base);
    const sdk = sdkRequire(process.cwd());
    const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
    const { StdioClientTransport } = sdk("@modelcontextprotocol/sdk/client/stdio.js");
    const server = new AgentSocket(e.s.root, binary, (disconnect) =>
      control.connect(disconnect, () => {}),
    );
    const client = new Client({ name: "untrusted", version: "1" }, { capabilities: {} });
    try {
      await server.start();
      const direct = createConnection(server.path);
      direct.on("error", () => {});
      direct.resume();
      await once(direct, "close");
      assert.equal((await manage("status")).sessions.length, 0);
      const transport = new StdioClientTransport({
        command: node,
        args: [
          "-e",
          'require(process.argv[1]).serveWorkbench("test")',
          join(base, "divano/macos/agent.cjs"),
        ],
        env: { HOME: base, PATH: "/usr/bin:/bin" },
        stderr: "inherit",
      });
      await client.connect(transport, { timeout: 5000 });
      const list = await client.listTools();
      assert.deepEqual(
        list.tools.map((t) => t.name),
        agentTools.map((t) => t.name),
      );
      const call = (name, args = {}) =>
        client.callTool({ name: "sine." + name, arguments: args }, undefined, { timeout: 5000 });
      const incoming = await call("status");
      assert.ok(!incoming.isError, JSON.stringify(incoming));
      const { id, code } = incoming.structuredContent;
      assert.equal((await call("list_bots")).isError, true);
      assert.equal((await call("create_task", { botId: f.botId, extra: true })).isError, true);
      await manage("allow", {
        id,
        code,
        botIds: [f.botId],
        scopes: ["read", "draft", "run"],
        budget: 1,
        repo: "",
      });
      const card = await call("create_task", {
        key: randomUUID(),
        botId: f.botId,
        label: "离线任务",
        instruction: "",
        kind: "manual",
      });
      const { cardId } = card.structuredContent;
      const job = await call("start_task", {
        key: randomUUID(),
        botId: f.botId,
        cardId,
        cardVersion: 1,
      });
      assert.equal(
        (await call("get_task", job.structuredContent)).structuredContent.status,
        "needs_approval",
      );
      assert.equal(f.sent.length, 0);
      const page = await call("get_workspace", { botId: f.botId });
      assert.doesNotMatch(JSON.stringify(page), /token|credential|\/(?:Users|private)\//i);
      await manage("revoke", { id });
      assert.equal((await call("list_bots")).isError, true);
      const next = (await call("status")).structuredContent;
      assert.notEqual(next.id, id);
      assert.equal(next.status, "waiting_for_user");
      await assert.rejects(
        manage("allow", { id, code, botIds: [f.botId], scopes: ["read"], repo: "", budget: 1 }),
      );
      assert.equal((await call("list_bots")).isError, true);
      await manage("allow", {
        id: next.id,
        code: next.code,
        botIds: [f.botId],
        scopes: ["read"],
        repo: "",
        budget: 1,
      });
      assert.equal((await call("list_bots")).structuredContent.bots.length, 1);
      assert.equal(
        (
          await call("create_task", {
            key: randomUUID(),
            botId: f.botId,
            label: "不可写",
            instruction: "",
            kind: "manual",
          })
        ).isError,
        true,
      );
      assert.equal(f.sent.length, 0);
    } finally {
      await client.close();
      control.close();
      server.close();
    }
  },
);

test("helper signature verification rejects missing flags and exceptional entitlements", async () => {
  const { parseCodeSignatureInfo, findDangerousEntitlements } =
    await import("./macos/Packaging/signing.mjs");
  assert.equal(parseCodeSignatureInfo("Identifier=example"), null);
  const signature = (flags) =>
    parseCodeSignatureInfo(
      "Identifier=example\nCodeDirectory v=20500 flags=" + flags + " hashes=2+1\n",
    );
  assert.equal(signature("0x0(none)").runtime, false);
  assert.equal(signature("0x10000(runtime)").runtime, true);
  assert.equal(signature("0x10002(adhoc,runtime)").adhoc, true);
  assert.equal(findDangerousEntitlements({}).length, 0);
  for (const item of [
    "cs.allow-jit",
    "cs.allow-unsigned-executable-memory",
    "cs.disable-library-validation",
    "cs.allow-dyld-environment-variables",
    "get-task-allow",
    "temporary-exception.files.absolute-path.read-write",
  ]) {
    const key = "com.apple.security." + item;
    assert.deepEqual(findDangerousEntitlements({ [key]: true }), [key]);
  }
});
