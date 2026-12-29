// Explicit developer check. Exercise the signed app as a real stdio client,
// including denials. No credentials, chat access or provider requests.
import * as NodeAssert from "node:assert/strict";
import * as NodePath from "node:path";
import { root } from "./start.mjs";
import { signedBundle } from "./macos/maintenance.mjs";
import { sdkRequire } from "./macos/Packaging/bundle-agent.mjs";
import { verifyBundleSignature } from "./macos/Packaging/signing.mjs";

const app = process.argv[2];
NodeAssert.ok(
  app && NodePath.isAbsolute(app) && app.endsWith(".app"),
  "Pass the candidate .app path",
);
const extraArgs = process.argv.slice(3);
const installed = extraArgs.includes("--installed");
const allowAdhoc = extraArgs.includes("--allow-adhoc");
NodeAssert.ok(!(installed && allowAdhoc), "已安装应用不可使用临时签名豁免参数。");
const expectedVersion = await signedBundle(app);
NodeAssert.ok(expectedVersion, "Candidate signature or bundle identifier is invalid");
const signature = verifyBundleSignature(app, { allowAdhoc });
console.log(
  signature.adhoc
    ? "PASS 临时签名测试夹具校验完成（严格签名、辅助组件标识与高风险权限检查）"
    : "PASS 生产签名校验完成（严格签名、辅助组件强化运行时与高风险权限检查）",
);
const sdk = sdkRequire(root);
const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = sdk("@modelcontextprotocol/sdk/client/stdio.js");
const client = new Client({ name: "divano-local-probe", version: "1.0.0" });
const command = NodePath.join(app, "Contents/Resources/deskctl");
const transport = new StdioClientTransport({ command, args: ["mcp"], stderr: "ignore" });
try {
  await client.connect(transport, { timeout: 12000 });
  NodeAssert.equal(client.getServerVersion().version, expectedVersion);
  const { tools } = await client.listTools();
  NodeAssert.deepEqual(tools.map((t) => t.name).sort(), ["desk_inspect", "desk_verify"]);
  NodeAssert.ok(
    tools.every((t) => t.annotations.readOnlyHint && t.inputSchema.additionalProperties === false),
  );
  console.log("PASS stdio initialized · only read-only desk_inspect and desk_verify");
  for (const [name, args] of [
    ["send_message", {}],
    ["desk_verify", { path: "out-of-scope" }],
    ["desk_install", {}],
    ["desk_inspect", { command: "forbidden" }],
  ]) {
    const denied = await client.callTool({ name, arguments: args });
    NodeAssert.equal(denied.isError, true);
    NodeAssert.equal(denied.structuredContent, undefined);
  }
  console.log("PASS rejected sending, installation, arbitrary path and command arguments");
  const call = async (name) => {
    const result = await client.callTool({ name, arguments: {} });
    NodeAssert.ok(!result.isError);
    const text = result.content[0].text;
    NodeAssert.doesNotMatch(
      text,
      /\/Users\/|@.*\.|https?:\/\/|token=|apiKey|cookie|password|threadId|messageId|stackTrace/iu,
    );
    const report = JSON.parse(text);
    NodeAssert.deepEqual(report, result.structuredContent);
    NodeAssert.equal(report.scope, "application");
    return report;
  };
  const tests = await call("desk_verify");
  NodeAssert.equal(tests.status, "ok");
  NodeAssert.ok(tests.tests >= 10 && tests.tests === tests.passed && tests.failed === 0);
  console.log("PASS signed offline receipt checks", tests.passed, "/", tests.tests);
  const check = await call("desk_inspect");
  NodeAssert.equal(check.version, expectedVersion);
  for (const id of ["bundle", "rules"])
    NodeAssert.equal(check.checks.find((c) => c.id === id)?.status, "ok");
  NodeAssert.ok(check.checks.some((c) => c.id === "service"));
  if (process.argv.includes("--installed")) {
    NodeAssert.equal(check.status, "ok");
    NodeAssert.ok(check.previous);
  }
  console.log(
    "PASS real MCP report (no account, path or chat content)",
    check.version,
    check.checks.map((c) => c.id + "=" + c.status).join(" "),
  );
  if (process.argv.includes("--installed")) console.log(JSON.stringify(check));
} finally {
  await client.close();
}

// Exercise the signed workbench entry point up to the relay boundary. None
// of these calls can open a socket against the user's account.
const workbench = new Client({ name: "sine-workbench-probe", version: "1.0.0" });
try {
  await workbench.connect(
    new StdioClientTransport({ command, args: ["workbench", "mcp"], stderr: "ignore" }),
    { timeout: 12000 },
  );
  NodeAssert.equal(workbench.getServerVersion().version, expectedVersion);
  const { tools } = await workbench.listTools();
  const { agentTools } = await import("./macos/native/agentTools.mjs");
  NodeAssert.deepEqual(
    tools.map((t) => t.name),
    agentTools.map((t) => t.name),
  );
  NodeAssert.ok(tools.every((t) => t.inputSchema.additionalProperties === false));
  for (const name of [
    "desk_inspect",
    "kb_search",
    "workbench.manage",
    "sine.decide",
    "sine.status",
  ]) {
    const denied = await workbench.callTool({ name, arguments: { path: "forbidden" } });
    NodeAssert.equal(denied.isError, true);
    NodeAssert.equal(denied.structuredContent, undefined);
  }
  console.log(
    "PASS signed deskctl workbench mcp ·",
    tools.length,
    "scoped tools, invalid arguments and admin calls rejected",
  );
} finally {
  await workbench.close();
}
