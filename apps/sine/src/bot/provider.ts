import { geminiFrames } from "./geminiFrames.ts";
import { geminiLaunch, resolveGemini, type GeminiPreferences } from "./gemini.ts";
import { sameBinding } from "./domain.ts";
import { text } from "./guards.ts";
import { NodeChildProcess, NodeFS, NodePath } from "./platform.ts";
import type { ServerProvider } from "@t3tools/contracts";
import { isTrialJob } from "./domain.ts";
import type { Action, Binding, Job, Provider, Receipt, Worker } from "./domain.ts";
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
  return pipeText(j, textFrames(), {
    binary,
    args,
    cwd: j.workspace_path,
    env: { HOME: process.env.HOME, PATH: process.env.PATH, LANG: process.env.LANG, NO_COLOR: "1" },
  });
}

type Launch = {
  binary: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  cleanup?: () => void;
};
function authorizedSend(j: Job, a: Action) {
  return (
    a.status === "executing" &&
    a.job_id === j.job_id &&
    hash(j.input_prompt) === j.objective_digest &&
    (isTrialJob(j)
      ? a.action_kind === "harness.model" &&
        j.depth === 1 &&
        JSON.parse(j.scope_json).effective === "L0_READONLY" &&
        JSON.parse(a.payload_json).input === j.objective_digest
      : a.action_kind === "provider.send" && !!a.ticket_id)
  );
}

function pipeText(j: Job, frames: ReturnType<typeof textFrames>, cmd: Launch): Worker {
  const child = NodeChildProcess.spawn(cmd.binary, cmd.args, {
    cwd: cmd.cwd,
    stdio: ["pipe", "pipe", "ignore"],
    shell: false,
    detached: true,
    env: cmd.env,
  });
  if (cmd.cleanup) child.once("close", cmd.cleanup);
  // A failed spawn has no pid and cannot have received any stdin. Absorb
  // Node's deferred error event, and fail preparation before send is entered.
  if (child.pid === undefined) {
    child.once("error", () => {});
    need(false, unavailable);
  }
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
      size += Buffer.byteLength(part);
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
        !sent && !released && authorizedSend(j, a) && !child.killed && child.exitCode === null,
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

// In contrast to the local Codex stdin pipe, a fresh Gemini process may
// authenticate at startup. Do not even spawn it until the claim is durable.
function deferred(j: Job, launch: () => Worker): Worker {
  let used = false;
  let running: Worker | undefined;
  return {
    release() {
      used = true;
      running?.release();
    },
    send(a) {
      need(!used && authorizedSend(j, a), unavailable);
      used = true;
      running = launch();
      return running.send(a);
    },
  };
}

export function stageGeminiText(
  binary: string,
  j: Job,
  auth: { profile?: string | undefined; key?: string | undefined } = {},
  progress?: (value: string) => void,
) {
  need(j.provider_id === "gemini" && !/^\s*[/!]|@/u.test(j.input_prompt), unavailable);
  let output = "";
  const frames = geminiFrames(j.model_id, (delta) => {
    need(!auth.key || !(output + delta).includes(auth.key), unavailable);
    output += delta;
    if (!isTrialJob(j) && progress && output.includes("\n")) {
      const complete = output.slice(0, output.lastIndexOf("\n"));
      if (complete.trim()) progress(text(complete, 32768, true));
    }
  });
  return deferred(j, () => {
    const cmd = geminiLaunch(
      binary,
      ["--model", j.model_id, "--output-format", "stream-json", "--approval-mode", "plan"],
      auth,
    );
    try {
      return pipeText(j, frames, cmd);
    } catch (error) {
      cmd.cleanup();
      throw error;
    }
  });
}

function agyFrames(model: string) {
  let id = "";
  let result: Receipt | undefined;
  return {
    accept(line: string) {
      try {
        const v = JSON.parse(line);
        if (result || v.error) return false;
        if (
          v.event === "init" &&
          !id &&
          v.init.model === model &&
          /^[a-z0-9-]{36}$/iu.test(v.conversation_id)
        ) {
          id = v.conversation_id;
          return true;
        }
        if (!id || v[v.event]?.conversation_id !== id) return false;
        if (v.event === "step_update")
          return ["system_message", "user_input", "agent_response"].includes(
            v.step_update.step_type,
          );
        if (
          v.event !== "result" ||
          v.result.status !== "SUCCESS" ||
          typeof v.result.response !== "string" ||
          !v.result.response
        )
          return false;
        result = { id, outcome: "success", reply: v.result.response };
        return true;
      } catch {
        return false;
      }
    },
    receipt: () => result,
  };
}

export class TextProvider implements Provider {
  readonly home: string;
  private readonly binary: string;
  preferences: () => GeminiPreferences = () => ({ gemini_path: "", auth_mode: "login" });
  progress?: (id: string, body: string) => void;
  private get agy() {
    return NodePath.join(this.home, "runtime/agy");
  }
  providers: readonly ServerProvider[] = [];
  constructor(home: string, binary: string) {
    this.home = home;
    this.binary = binary;
  }
  binding(provider: string, model: string): Binding | undefined {
    if (provider === "gemini") {
      try {
        return resolveGemini(this.preferences(), model).binding;
      } catch {
        return;
      }
    }
    const p = this.providers.find(
      (item) => item.instanceId === provider && item.driver === provider,
    );
    if (
      !["codex", "antigravity"].includes(provider) ||
      !p ||
      !p.models.some((m) => m.slug === model && !m.isCustom) ||
      !NodePath.isAbsolute(provider === "codex" ? this.binary : this.agy)
    )
      return;
    const connection = connectionStamp(this.home, p);
    const account =
      provider === "antigravity" && connection ? hash("agy|" + connection) : accountStamp(p);
    if (!account || !connection) return;
    try {
      const path = NodeFS.realpathSync(provider === "codex" ? this.binary : this.agy),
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
    if (j.provider_id === "gemini")
      return deferred(j, () => {
        const { binary, auth, binding } = resolveGemini(this.preferences(), j.model_id);
        need(sameBinding(j, binding), unavailable);
        return stageGeminiText(binary, j, auth, (value) => this.progress?.(j.job_id, value));
      });
    if (j.provider_id === "antigravity")
      return deferred(j, () => {
        need(sameBinding(j, this.binding(j.provider_id, j.model_id)), unavailable);
        const settings = {
          toolPermission: "request-review",
          useG1Credits: false,
          permissions: {
            allow: [],
            deny: [
              "read_file(*)",
              "write_file(*)",
              "command(*)",
              "read_url(*)",
              "execute_url(*)",
              "mcp(*)",
            ],
          },
        };
        const binary = NodeFS.realpathSync(this.agy);
        const profile = NodePath.join(
          this.home,
          "userdata/providers/antigravity",
          hash("antigravity"),
        );
        const temp = NodeFS.mkdtempSync(NodePath.join(j.workspace_path, ".agy-"));
        const cleanup = () => NodeFS.rmSync(temp, { recursive: true, force: true });
        // The embedded driver has no access to the project, the desktop store or
        // other providers. Its only writable directory is removed when it exits.
        const policy =
          '(version 1)(deny default)(import "dyld-support.sb")(allow process-exec (literal (param "AGY")))(allow sysctl-read mach-lookup system-socket network-outbound ipc-posix-shm*)(allow file-read-metadata)(allow file-map-executable (literal (param "AGY"))(subpath "/System/Library")(subpath "/usr/lib"))(allow file-read* (literal (param "AGY"))(subpath (param "AUTH"))(subpath "/System")(subpath "/usr/lib")(subpath "/usr/share")(subpath "/private/etc")(subpath "/Library/Keychains")(subpath "/Library/Preferences")(literal "/dev/null")(literal "/dev/urandom")(literal "/dev/random"))(allow file-read* file-write* (subpath (param "TEMP"))(literal "/dev/null"))';
        try {
          return pipeText(j, agyFrames(j.model_id), {
            binary: "/usr/bin/sandbox-exec",
            cwd: temp,
            cleanup,
            args: [
              "-D",
              "AGY=" + binary,
              "-D",
              "AUTH=" + NodePath.join(profile, "antigravity-acp"),
              "-D",
              "TEMP=" + temp,
              "-p",
              policy,
              binary,
              "--no-server",
              "--disable-slash-commands",
              "--mode",
              "plan",
              "--sandbox",
              "--effort",
              j.thinking_level,
              "--model",
              j.model_id,
              "--output-format",
              "stream-json",
              "--settings",
              JSON.stringify(settings),
              "-p",
              "Respond only to the supplied stdin text. No tools.",
            ],
            env: {
              HOME: temp,
              TMPDIR: temp,
              GEMINI_HOME: profile,
              PATH: "/usr/bin:/bin",
              AGY_CLI_DISABLE_AUTO_UPDATE: "true",
              AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
              AGY_ACP_FORCE_FILE_STORAGE: "1",
              NO_COLOR: "1",
            },
          });
        } catch (error) {
          cleanup();
          throw error;
        }
      });
    need(j.provider_id === "codex", unavailable);
    return stageText(this.binary, j);
  }
}
