// Run only against a signed bundle and a temporary vault. No provider or real user data.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import { sdkRequire } from "./macos/Packaging/bundle-agent.mjs";
import { root } from "./start.mjs";
import { signedBundle } from "./macos/maintenance.mjs";

const app = process.argv[2];
NodeAssert.ok(app && NodePath.isAbsolute(app) && (await signedBundle(app)));
const deskctl = NodePath.join(app, "Contents/Resources/deskctl");
const sdk = sdkRequire(root);
const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
const { StdioClientTransport } = sdk("@modelcontextprotocol/sdk/client/stdio.js");
const home = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync(NodeOS.tmpdir()), "desk-kb-"));
const vault = NodePath.join(home, "本机笔记");
const config = NodePath.join(home, "Library/Application Support/Divano Desk T3/knowledge.json");
const note = "公开/协作 测试.md";
const secret = "SHOULD_NOT_SURFACE";
const content =
  "# 复核\n" + "记录\n".repeat(215) + "查找测试 αβ  \n" + "🙂".repeat(9000) + "\n完成\n";
const client = new Client({ name: "desk-knowledge-test", version: "1.0.0" }, { capabilities: {} });
const env = { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
// Never give a production helper an alternate account root. Exercise the
// packaged MCP with a fake OS identity in a separate, disposable test process.
// Neither this entrypoint nor SINE_CHECKS is shipped.
const fixtureHelper = NodePath.join(home, "DeskNotes");
const fixtureNode = NodePath.join(home, "node");
const query = (request) =>
  JSON.parse(
    NodeChildProcess.execFileSync(fixtureHelper, [], {
      input: JSON.stringify(request),
      encoding: "utf8",
      env,
      timeout: 8000,
    }),
  );
const put = (name, data) => {
  NodeFS.mkdirSync(NodePath.join(name, ".."), { recursive: true });
  NodeFS.writeFileSync(name, data, { mode: 0o600 });
};
function connect(path) {
  const stat = NodeFS.statSync(path, { bigint: true });
  put(
    config,
    JSON.stringify({
      root: path,
      device: String(stat.dev),
      inode: String(stat.ino),
      id: NodeCrypto.randomUUID(),
    }),
  );
}
async function call(name, args, blocked = false) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 8000 });
  NodeAssert.equal(!!response.isError, blocked, name + " permission mismatch");
  const out = JSON.stringify(response);
  NodeAssert.ok(!out.includes(secret) && !out.includes(home));
  if (blocked) {
    NodeAssert.equal(response.structuredContent, undefined);
    return;
  }
  const data = JSON.parse(response.content[0].text);
  NodeAssert.deepEqual(response.structuredContent, data);
  return data;
}
try {
  NodeFS.copyFileSync(
    NodePath.join(app, "Contents/MacOS/node"),
    fixtureNode,
    NodeFS.constants.COPYFILE_FICLONE,
  );
  NodeChildProcess.execFileSync("/usr/bin/swiftc", [
    "-D",
    "SINE_CHECKS",
    "-parse-as-library",
    "divano/macos/KnowledgeStore.swift",
    "divano/macos/Packaging/NoteQuery.swift",
    "-o",
    fixtureHelper,
  ]);
  NodeAssert.throws(() => query({ op: "status" }));
  console.log("PASS no configured folder fails closed");
  const blocked = [
    ".obsidian/test.md",
    ".git/notes.md",
    ".hidden.md",
    "附件/file.md",
    "assets/image.md",
    "配置/key.md",
    "canvas/draft.md",
    "Excalidraw/board.md",
    "board.excalidraw.md",
    "map.canvas.md",
    "AGENTS.md",
    "guide.json",
    "video.pdf",
    "bad.md",
    "a.md/hidden.txt",
    "hidden-folder/index.md",
    "invisible.md",
  ];
  for (const name of blocked) put(NodePath.join(vault, name), secret);
  put(NodePath.join(vault, "bad.md"), Buffer.from([0, 255, 254, 0]));
  put(NodePath.join(vault, "drawing.md"), "---\nexcalidraw-plugin: parsed\n---\n" + secret);
  for (const path of ["hidden-folder", "invisible.md"])
    NodeChildProcess.execFileSync("/usr/bin/chflags", ["hidden", NodePath.join(vault, path)]);
  const other = NodePath.join(home, "outside");
  put(NodePath.join(other, "private.md"), secret);
  NodeFS.symlinkSync(other, NodePath.join(vault, "escape"));
  NodeFS.symlinkSync(NodePath.join(other, "private.md"), NodePath.join(vault, "link.md"));
  NodeFS.linkSync(NodePath.join(other, "private.md"), NodePath.join(vault, "hard.md"));
  NodeChildProcess.execFileSync("/usr/bin/mkfifo", [NodePath.join(vault, "pipe.md")]);
  put(NodePath.join(vault, note), content);
  put(NodePath.join(vault, "é.MD"), "第二份\n");
  connect(vault);
  const status = query({ op: "status" });
  NodeAssert.equal(status.name, "本机笔记");
  NodeFS.chmodSync(config, 0o644);
  NodeAssert.throws(() => query({ op: "status" }));
  NodeFS.chmodSync(config, 0o600);
  for (const request of [
    { op: "write", path: note },
    { op: "search", query: "", root: other },
    { op: "read", path: note, page: 0 },
    { op: "read", path: note, selection: NodeCrypto.randomUUID() },
  ]) {
    NodeAssert.throws(() => query(request));
  }
  console.log(
    "PASS private configuration required, CLI rejects writes, foreign roots, invalid pages and stale selection",
  );
  NodeAssert.equal(query({ op: "search", query: "查找测试" }).results[0].path, note);
  NodeAssert.throws(() =>
    NodeChildProcess.execFileSync(deskctl, ["kb"], { env, input: '{"op":"status"}' }),
  );
  const sealed = new Client({ name: "spoofed-home", version: "1.0" }, { capabilities: {} });
  try {
    await sealed.connect(
      new StdioClientTransport({ command: deskctl, args: ["kb", "mcp"], env, stderr: "ignore" }),
    );
    NodeAssert.equal(
      (await sealed.callTool({ name: "desk_kb_search", arguments: { query: "" } })).isError,
      true,
    );
  } finally {
    await sealed.close();
  }
  console.log("PASS signed knowledge CLI and MCP reject a substituted HOME");
  const transport = new StdioClientTransport({
    command: fixtureNode,
    args: [
      "-e",
      'require("node:os").userInfo=()=>({homedir:process.env.HOME});require(process.argv[1]).serveKnowledge("test")',
      NodePath.join(app, "Contents/Resources/divano/macos/agent.cjs"),
    ],
    env,
    stderr: "ignore",
  });
  await client.connect(transport, { timeout: 10000 });
  const { tools } = await client.listTools();
  NodeAssert.deepEqual(tools.map((x) => x.name).sort(), ["desk_kb_read", "desk_kb_search"]);
  NodeAssert.ok(
    tools.every(
      (x) =>
        x.annotations.readOnlyHint &&
        !x.annotations.openWorldHint &&
        x.inputSchema.additionalProperties === false,
    ),
  );
  const search = (q) => call("desk_kb_search", { query: q });
  const read = (path, page = 1) => call("desk_kb_read", { path, page });
  const all = await search("");
  NodeAssert.equal(all.total, 2);
  const one = await call("desk_kb_search", { query: "", limit: 1, offset: 1 });
  NodeAssert.equal(one.results.length, 1);
  NodeAssert.equal(one.results[0].path, all.results[1].path);
  NodeAssert.equal((await search(secret)).total, 0);
  NodeAssert.equal((await search("协作 测试")).results[0].path, note);
  NodeAssert.equal((await read("é.MD")).text, "第二份\n");
  console.log(
    "PASS isolated MCP exposes only read-only search and read, supports Chinese paths and result paging",
  );
  const hit = (await search("查找测试 ΑΒ")).results[0];
  NodeAssert.equal(hit.line, 217);
  NodeAssert.ok(hit.page >= 2);
  const found = await read(hit.path, hit.page);
  NodeAssert.ok(found.text.includes("查找测试"));
  let text = "";
  for (let page = 1; page <= found.pages; page++) {
    const chunk = await read(note, page);
    NodeAssert.equal(chunk.page, page);
    NodeAssert.ok(chunk.endLine - chunk.startLine < 200);
    text += chunk.text;
  }
  NodeAssert.equal(text, content);
  put(NodePath.join(vault, "文档.markdown"), "不同扩展名\r\n");
  put(NodePath.join(vault, "空笔记.md"), "");
  put(NodePath.join(vault, "oversized.md"), "X".repeat(4 * 1024 * 1024 + 1));
  put(NodePath.join(vault, "config.markdown"), secret);
  put(NodePath.join(vault, "board.excalidraw.markdown"), secret);
  const partial = await search("");
  NodeAssert.equal(partial.partial, true);
  NodeAssert.equal(partial.total, 4);
  NodeAssert.equal((await read("空笔记.md")).text, "");
  NodeAssert.equal((await read("文档.markdown")).text, "不同扩展名\r\n");
  await call("desk_kb_read", { path: "oversized.md" }, true);
  for (const path of [
    "文档.markdown",
    "空笔记.md",
    "oversized.md",
    "config.markdown",
    "board.excalidraw.markdown",
  ])
    NodeFS.unlinkSync(NodePath.join(vault, path));
  NodeAssert.equal((await search("")).partial, false);
  console.log(
    "PASS hit opens its page with line numbers, long lines and Unicode reconstruct verbatim",
  );
  for (const path of [
    ...blocked,
    "drawing.md",
    "../outside/private.md",
    NodePath.join(other, "private.md"),
    "link.md",
    "hard.md",
    "escape/private.md",
    "pipe.md",
    "公开/../é.MD",
    "./é.MD",
    "%2e%2e/private.md",
    "file:///etc/hosts",
    "公开\\协作 测试.md",
    "é.MD\0",
  ]) {
    await call("desk_kb_read", { path }, true);
  }
  for (const [name, args] of [
    ["desk_inspect", {}],
    ["send_message", {}],
    ["desk_kb_write", { path: note }],
    ["desk_kb_read", { path: note, page: 0 }],
    ["desk_kb_read", { path: note, page: true }],
    ["desk_kb_search", { query: "", limit: 30 }],
    ["desk_kb_search", { query: "", root: home }],
    ["desk_kb_search", { query: "a".repeat(129) }],
    ["desk_kb_search", { query: 3 }],
    ["desk_kb_read", { path: note, op: "search" }],
  ]) {
    await call(name, args, true);
  }
  console.log(
    "PASS rejected hidden files, configs, attachments, canvases, traversal, links, FIFO, invalid arguments, writes and dispatch",
  );
  NodeAssert.equal(NodeFS.readFileSync(NodePath.join(vault, note), "utf8"), content);
  put(NodePath.join(vault, note), "更新后");
  NodeAssert.equal((await read(note)).text, "更新后");
  NodeFS.renameSync(NodePath.join(vault, "公开"), NodePath.join(vault, "旧目录"));
  NodeFS.symlinkSync(other, NodePath.join(vault, "公开"));
  await call("desk_kb_read", { path: note }, true);
  NodeFS.renameSync(vault, NodePath.join(home, "before"));
  put(NodePath.join(vault, note), secret);
  await call("desk_kb_search", { query: "" }, true);
  NodeFS.unlinkSync(config);
  await call("desk_kb_read", { path: note }, true);
  connect(vault);
  await call("desk_kb_search", { query: "" }, true);
  console.log(
    "PASS content refresh, replaced folders, disconnection and stale client after selection change",
  );
} finally {
  await client.close();
  NodeFS.rmSync(home, { recursive: true, force: true });
}
