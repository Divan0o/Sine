// Identical scripted replies for in-process tests and the disposable signed-package peer.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

const check = "回退步骤";
const quote = "- 回退步骤须由值班同事复核";
const goal = "按清单整理发布说明，逐项核查。";
const reference = "- 记录发布范围";
const domain = reference + "\n" + quote;
const patches = {
  general: "先按主题分组并复查顺序",
  domain: "逐条核对发布范围和回退步骤",
};
const lesson = "交付发布清单前，按原文逐项核对回退责任。";
const modelRequest = (f, changes = {}) => ({
  botId: f.botId,
  generation: 1,
  key: NodeCrypto.randomUUID(),
  once: true,
  engine: "model",
  goal,
  material: quote,
  checks: [check],
  ...changes,
});
function response(input) {
  const { phase, target } = input;
  switch (phase) {
    case "propose":
      return {
        general: { target, patch: patches.general },
        domain: { target, patch: patches.domain },
      };
    case "reference":
      return reference;
    case "general":
      return reference + "\n- 分组核查";
    case "domain":
      return domain;
    case "compose":
      return {
        behavioral_contrast: [
          { variant: "domain", check, quote, observation: "领域版补全了回退责任的核对要求。" },
        ],
        adopted_variant: "domain",
        composed_md: domain,
      };
    case "reflect":
      return { target, strategy: patches.domain, quote, lesson };
    default:
      throw new Error("unexpected turn");
  }
}

export { check, quote, goal, reference, domain, patches, lesson, modelRequest, response };

// The signed-package peer and process-group tests both check the real argv.
export function assertTextCommand(args, model) {
  NodeAssert.equal(args[0], "exec");
  NodeAssert.equal(args.at(-1), "-");
  NodeAssert.equal(args.filter((x) => x === "--sandbox").length, 1);
  NodeAssert.equal(args.filter((x) => x === "--model").length, 1);
  NodeAssert.ok(!args.some((x) => x.startsWith("--enable") || x.startsWith("--dangerously")));
  const pair = (flag, value) =>
    NodeAssert.ok(args.some((a, i) => a === flag && args[i + 1] === value));
  pair("--model", model);
  pair("--sandbox", "read-only");
  for (const flag of [
    "--ignore-user-config",
    "--ignore-rules",
    "--ephemeral",
    "--no-subagents",
    "--json",
    "--skip-git-repo-check",
  ])
    NodeAssert.ok(args.includes(flag));
  for (const config of [
    'model_provider="sine_openai_once"',
    'model_providers.sine_openai_once={name="OpenAI",wire_api="responses",requires_openai_auth=true,supports_websockets=false,request_max_retries=0,stream_max_retries=0}',
    "project_doc_max_bytes=0",
    "mcp_servers={}",
    "include_environment_context=false",
    "include_apps_instructions=false",
    "skills.include_instructions=false",
    "memories.use_memories=false",
    "memories.generate_memories=false",
    "tools.experimental_request_user_input.enabled=false",
    "tools.update_plan.enabled=false",
    'web_search="disabled"',
    "sandbox_workspace_write.network_access=false",
  ])
    pair("-c", config);
  for (const tool of [
    "computer_use",
    "browser_use_external",
    "image_generation",
    "apps",
    "code_mode",
    "js_repl",
    "request_permissions_tool",
    "external_agent_memory_import",
    "shell_snapshot",
    "shell_tool",
    "browser_use",
    "unified_exec",
    "view_image",
    "goals",
    "sleep_tool",
    "default_mode_request_user_input",
    "send_message_to_user_async",
    "skill_mcp_dependency_install",
    "remote_plugin",
    "mcp_connection_sharing",
    "unbounded_connection_retries",
    "unified_exec_tty",
    "hooks",
    "multi_agent",
    "plugins",
  ])
    pair("--disable", tool);
}

if (import.meta.main) {
  assertTextCommand(process.argv.slice(2), "gpt-test");
  const raw = NodeFS.readFileSync(0, "utf8");
  let text;
  if (raw === "离线收件箱测试") text = "离线任务已完成";
  else if (raw.startsWith("复用已批准的经验\n\n")) {
    NodeAssert.ok(raw.includes(lesson));
    text = "仅复用了已审批条目";
  } else {
    const data = JSON.parse(raw);
    NodeFS.appendFileSync(new URL("./harness-turns.log", import.meta.url), data.phase + "\n");
    NodeAssert.equal(data.goal, goal);
    NodeAssert.ok(data.experience.some((line) => line.includes("Ref → 组合")));
    if (data.phase === "reference") NodeAssert.equal(data.patch, undefined);
    if (["general", "domain"].includes(data.phase))
      NodeAssert.equal(data.patch, patches[data.phase]);
    if (data.phase === "compose") NodeAssert.equal(data.answers.domain, domain);
    if (data.phase === "reflect") NodeAssert.equal(data.selected, domain);
    const result = response(data);
    text = typeof result === "string" ? result : JSON.stringify(result);
  }
  for (const frame of [
    { type: "thread.started", thread_id: NodeCrypto.randomUUID() },
    { type: "item.completed", item: { type: "agent_message", text } },
    { type: "turn.completed" },
  ])
    console.log(JSON.stringify(frame));
}
