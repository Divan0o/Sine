import { NodeChildProcess, NodeFS, NodePath } from "./platform.ts";
import type { ServerProvider } from "@t3tools/contracts";
import { isTrialJob } from "./domain.ts";
import type { Binding, Job, Provider, Receipt, Worker } from "./domain.ts";
import { accountStamp, connectionStamp, hash, need, unavailable } from "./guards.ts";

// Consume frames while the worker is alive. A reconnect, unknown item or
// extra turn is terminal even if a later frame would claim success.
function textFrames() {
  let id = "",
    reply = "",
    began = false,
    completed = false;
  function accept(line: string) {
    if (completed) return false;
    try {
      const event = JSON.parse(line);
      if (event.error || (event.item && !["reasoning", "agent_message"].includes(event.item.type)))
        return false;
      if (event.type === "thread.started") {
        if (id || typeof event.thread_id !== "string" || !event.thread_id) return false;
        id = event.thread_id;
      } else if (!id) return false;
      else if (event.type === "turn.started") {
        if (began || reply) return false;
        began = true;
      } else if (["item.started", "item.updated", "item.completed"].includes(event.type)) {
        if (!event.item) return false;
        if (event.type === "item.completed" && event.item.type === "agent_message") {
          if (typeof event.item.text !== "string" || !event.item.text) return false;
          reply = event.item.text;
        }
      } else if (event.type === "turn.completed") completed = true;
      else return false;
      return true;
    } catch {
      return false;
    }
  }
  return {
    accept,
    receipt(): Receipt | undefined {
      return completed && id && reply ? { id, reply, outcome: "success" } : undefined;
    },
  };
}

// One explicitly approved, single-turn text request. Never start a shell, consume
// launch arguments from a job, or inherit tools / hooks from the user's profile.
export function stageText(binary: string, j: Job): Worker {
  need(["low", "medium", "high", "xhigh"].includes(j.thinking_level), unavailable);
  const args = [
    "exec",
    "--ignore-user-config",
    "--ignore-rules",
    "--ephemeral",
    "--no-subagents",
    "--skip-git-repo-check",
    "--sandbox",
    "read-only",
    "--json",
    "--model",
    j.model_id,
    // Only the approved stdin may supply private context. The CLI can
    // otherwise append the workspace, skill catalog and host memories.
    ...[
      // The CLI's built-in transport can silently replay a dropped stream
      // before reporting an error. Keep OpenAI's native login and endpoint
      // selection, with no socket fallback or HTTP / stream retries.
      'model_provider="sine_openai_once"',
      'model_providers.sine_openai_once={name="OpenAI",wire_api="responses",requires_openai_auth=true,supports_websockets=false,request_max_retries=0,stream_max_retries=0}',
      "model_reasoning_effort=" + JSON.stringify(j.thinking_level),
      "sandbox_workspace_write.network_access=false",
      "mcp_servers={}",
      "tools.experimental_request_user_input.enabled=false",
      "tools.update_plan.enabled=false",
      'web_search="disabled"',
      "project_doc_max_bytes=0",
      "include_environment_context=false",
      "include_apps_instructions=false",
      "skills.include_instructions=false",
      "memories.use_memories=false",
      "memories.generate_memories=false",
    ].flatMap((setting) => ["-c", setting]),
    ...[
      "computer_use",
      "browser_use",
      "browser_use_external",
      "image_generation",
      "js_repl",
      "code_mode",
      "request_permissions_tool",
      "external_agent_memory_import",
      "shell_tool",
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
      "plugins",
      "apps",
      "multi_agent",
      "shell_snapshot",
    ].flatMap((flag) => ["--disable", flag]),
    "-",
  ];
  const child = NodeChildProcess.spawn(binary, args, {
    cwd: j.workspace_path,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    detached: true,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: process.env.LANG, NO_COLOR: "1" },
  });
  let sent = false,
    released = false;
  let timeout: AbortSignal | undefined;
  const release = () => {
    timeout?.removeEventListener("abort", release);
    if (released) return;
    released = true;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        /* The staged process group is gone. */
      }
    }
  };
  // An exited leader may still have descendants holding the output pipe.
  child.once("exit", release);
  const done = new Promise<Receipt | undefined>((resolve) => {
    const frames = textFrames();
    let partial = "",
      size = 0;
    const interrupt = () => {
      release();
      resolve(undefined);
    };
    child.once("error", interrupt);
    child.stdin.once("error", interrupt);
    child.stdout.once("error", interrupt);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (part: string) => {
      size += part.length;
      if (size > 512_000) return interrupt();
      const lines = (partial + part).split("\n");
      partial = lines.pop()!;
      if (!lines.every(frames.accept)) interrupt();
    });
    child.once("close", (code) => {
      if (code !== 0 || !sent || (partial && !frames.accept(partial))) return resolve(undefined);
      resolve(frames.receipt());
    });
  });
  return {
    release,
    send: async (a) => {
      need(
        !sent &&
          !released &&
          a.status === "executing" &&
          (isTrialJob(j)
            ? a.action_kind === "harness.model" &&
              j.depth === 1 &&
              JSON.parse(j.scope_json).effective === "L0_READONLY" &&
              JSON.parse(a.payload_json).input === j.objective_digest
            : a.action_kind === "provider.send" && !!a.ticket_id) &&
          !child.killed &&
          child.exitCode === null &&
          a.job_id === j.job_id &&
          hash(j.input_prompt) === j.objective_digest,
        unavailable,
      );
      sent = true;
      timeout = AbortSignal.timeout(300_000);
      timeout.addEventListener("abort", release, { once: true });
      child.stdin.end(j.input_prompt, "utf8");
      return done;
    },
  };
}

export class TextProvider implements Provider {
  readonly home: string;
  private readonly binary: string;
  providers: readonly ServerProvider[] = [];
  constructor(home: string, binary: string) {
    this.home = home;
    this.binary = binary;
  }
  binding(provider: string, model: string): Binding | undefined {
    const p = this.providers.find(
      (item) => item.instanceId === provider && item.driver === provider,
    );
    if (
      provider !== "codex" ||
      !p ||
      !p.models.some((m) => m.slug === model && !m.isCustom) ||
      !NodePath.isAbsolute(this.binary)
    )
      return;
    const account = accountStamp(p),
      connection = connectionStamp(this.home, p);
    if (!account || !connection) return;
    try {
      const path = NodeFS.realpathSync(this.binary),
        st = NodeFS.statSync(path, { bigint: true });
      if (!st.isFile() || !(st.mode & 0o111n)) return;
      return {
        provider_id: provider,
        model_id: model,
        account_stamp: account,
        connection_stamp: hash([connection, path, st.dev, st.ino, st.ctimeNs].join("|")),
      };
    } catch {
      return;
    }
  }
  prepare(j: Job) {
    return stageText(this.binary, j);
  }
}
