import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import { fixture, approveLive } from "./bot-fixture.mjs";
import { validCheckpoint } from "../apps/sine/src/bot/checkpoint.ts";
import { hash } from "../apps/sine/src/bot/guards.ts";
import { TextProvider } from "../apps/sine/src/bot/provider.ts";
import { sendTurn } from "../apps/sine/src/bot/workbench.ts";

const hasMacSandbox =
  NodeFS.existsSync("/usr/bin/sandbox-exec") && NodeFS.existsSync("/usr/bin/cc");
const skipReason = hasMacSandbox
  ? false
  : "需要 macOS Seatbelt (/usr/bin/sandbox-exec) 与 /usr/bin/cc";

const CONV_ID = "11111111-2222-3333-4444-555555555555";
const MODEL = "gemini-offline-synth";
const ticketFor = (s, id) => s.get("SELECT * FROM approval_tickets WHERE job_id=?", id);
const agyTempDirs = (dir) =>
  NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir).filter((name) => name.startsWith(".agy-")) : [];

// The workspace is private to this job. Observe the actual child lifecycle
// rather than sleeping while the process starts or its close handler runs.
function workspaceEvent(dir, predicate) {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!predicate(agyTempDirs(dir))) return;
      watcher.close();
      resolve();
    };
    const watcher = NodeFS.watch(dir, { recursive: true }, check);
    watcher.once("error", reject);
    check();
  });
}
const waitForNoTemp = (dir) => workspaceEvent(dir, (names) => names.length === 0);
const waitForReadyMarker = (dir) =>
  workspaceEvent(dir, (names) =>
    names.some((name) => NodeFS.existsSync(NodePath.join(dir, name, "ready"))),
  );

// Compile a tiny offline stand-in instead of mocking prepare or Seatbelt.
// Every successful receipt verifies argv, stdin, env and OS isolation.
function fakeCliSource({ homeForbidden, wsForbiddenRead, wsForbiddenWrite }) {
  return String.raw`#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *arg(int count, char **args, const char *name) {
  for (int i=1; i<count; i++) if (!strcmp(args[i], name)) return i+1<count ? args[i+1] : "";
  return NULL;
}
#define ARG(s) arg(argc,argv,s)
int main(int argc, char **argv) {
  char input[128]={0}, mode[40]={0}, path[4096];
  if (getenv("SINE_SYNTHETIC_SECRET") || !getenv("GEMINI_HOME") ||
      !ARG("--sandbox") || !ARG("--disable-slash-commands") || !ARG("--no-server") ||
      strcmp(ARG("--mode"), "plan") || strcmp(ARG("--model"), "${MODEL}") ||
      strcmp(ARG("--output-format"), "stream-json")) return 2;
  const char *settings = ARG("--settings");
  const char *denies[]={"read_file(*)","write_file(*)","command(*)","read_url(*)","execute_url(*)","mcp(*)"};
  for (int i=0; i<6; i++) if (!settings || !strstr(settings, denies[i])) return 3;
  if (fopen(${JSON.stringify(homeForbidden)},"r") || fopen(${JSON.stringify(wsForbiddenRead)},"r") ||
      fopen(${JSON.stringify(wsForbiddenWrite)},"w")) return 4;
  snprintf(path,sizeof path,"%s/antigravity-acp/mode",getenv("GEMINI_HOME"));
  FILE *f=fopen(path,"r");
  if (!f || fscanf(f,"%39s",mode)!=1 || !fgets(input,sizeof input,stdin)) return 5;
  const char *effort = ARG("--effort");
  if (strcmp(input,effort ? effort : "default")) return 6;
  puts("{\"event\":\"init\",\"conversation_id\":\"${CONV_ID}\",\"init\":{\"model\":\"${MODEL}\"}}");
  if (!strcmp(mode,"hang")) {
    FILE *ready=fopen("ready","w"); if (!ready) return 7;
    fputs("ready",ready); fclose(ready); pause();
  }
  if (!strcmp(mode,"tool"))
    puts("{\"event\":\"step_update\",\"step_update\":{\"conversation_id\":\"${CONV_ID}\",\"step_type\":\"tool_call\"}}");
  puts("{\"event\":\"result\",\"result\":{\"conversation_id\":\"${CONV_ID}\",\"status\":\"SUCCESS\",\"response\":\"完成核对\"}}");
  return !strcmp(mode,"error");
}`;
}
function setupAgyHarness(t) {
  const f = fixture(t);
  const realHome = NodeFS.realpathSync(f.home);
  const unusedCodex = NodePath.join(realHome, "unused-codex");
  const binary = NodePath.join(realHome, "runtime/agy");
  const profile = NodePath.join(realHome, "userdata/providers/antigravity", hash("antigravity"));
  const authDir = NodePath.join(profile, "antigravity-acp");
  const buildDir = NodePath.join(realHome, "build-synth");
  const probeWs = NodePath.join(realHome, "probe-workspace");
  const homeForbidden = NodePath.join(realHome, "synth-home-secret.txt");
  const wsForbiddenRead = NodePath.join(probeWs, "synth-project-note.txt");
  const wsForbiddenWrite = NodePath.join(probeWs, "synth-escape.txt");
  const modeFile = NodePath.join(authDir, "mode");
  const tokenFile = NodePath.join(authDir, "antigravity-oauth-token");

  NodeFS.mkdirSync(NodePath.dirname(binary), { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(authDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(buildDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(probeWs, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(homeForbidden, "synthetic-home-only", { mode: 0o600 });
  NodeFS.writeFileSync(wsForbiddenRead, "synthetic-project-only", { mode: 0o600 });
  NodeFS.writeFileSync(tokenFile, "synthetic-token", { mode: 0o600 });
  NodeFS.writeFileSync(modeFile, "success\n", { mode: 0o600 });

  const sourcePath = NodePath.join(buildDir, "fake-agy.c");
  NodeFS.writeFileSync(
    sourcePath,
    fakeCliSource({ homeForbidden, wsForbiddenRead, wsForbiddenWrite }),
    { mode: 0o600 },
  );
  NodeChildProcess.execFileSync(
    "/usr/bin/cc",
    ["-O2", "-Wall", "-Wextra", "-Werror", "-o", binary, sourcePath],
    {
      env: { PATH: "/usr/bin:/bin", HOME: buildDir, TMPDIR: buildDir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  NodeFS.chmodSync(binary, 0o700);
  t.after(() => NodeFS.rmSync(buildDir, { recursive: true, force: true }));

  const provider = new TextProvider(realHome, unusedCodex);
  provider.providers = [
    {
      instanceId: "antigravity",
      enabled: true,
      installed: true,
      auth: { status: "authenticated", profileId: "synthetic" },
      driver: "antigravity",
      models: [
        {
          slug: MODEL,
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                type: "select",
                role: "reasoning",
                id: "reasoningEffort",
                options: ["low", "medium", "high", "unsupported"].map((id) => ({ id })),
              },
            ],
          },
        },
      ],
    },
  ];
  f.provider.binding = (p, m) => provider.binding(p, m);
  f.provider.efforts = (p, m) => provider.efforts(p, m);
  f.provider.prepare = (job) => provider.prepare(job);

  const e = f.engine();
  const botId = e.configure({
    name: "本地替身",
    slug: "agy-offline",
    files: false,
    provider: "antigravity",
    model: MODEL,
  });

  const setMode = (mode) => NodeFS.writeFileSync(modeFile, mode + "\n", { mode: 0o600 });
  const turn = (thinking_level, prompt = "核对这段离线文本") => ({
    botId,
    generation: 1,
    key: NodeCrypto.randomUUID(),
    prompt,
    previous: "",
    thinking_level,
  });

  return { f, e, tokenFile, turn, setMode, wsForbiddenWrite };
}

NodeTest.test(
  "real Antigravity adapter under Seatbelt binds each L3 ticket, rejects tool frames and never retries ambiguous writes",
  { skip: skipReason, timeout: 30000 },
  async (t) => {
    const { f, e, turn, setMode, wsForbiddenWrite, tokenFile } = setupAgyHarness(t);
    const guard = "SINE_SYNTHETIC_SECRET";
    const old = process.env[guard];
    process.env[guard] = "test-only";
    t.after(() => {
      if (old === undefined) delete process.env[guard];
      else process.env[guard] = old;
    });
    for (const level of ["default", "low", "high"]) {
      const id = sendTurn(e, turn(level, level)),
        job = f.job(id);
      const ticket = ticketFor(e.s, id);
      NodeAssert.equal(ticket.status, "pending");
      NodeAssert.equal(ticket.risk_level, "L3");
      NodeAssert.equal(f.action(id), undefined);
      NodeAssert.deepEqual(agyTempDirs(job.workspace_path), []);
      NodeAssert.ok(validCheckpoint(e.s, job));
      await approveLive(e, id);
      await waitForNoTemp(job.workspace_path);
      NodeAssert.equal(f.job(id).status, "completed");
      NodeAssert.equal(f.job(id).summary_md, "完成核对");
      NodeAssert.equal(f.action(id).status, "confirmed_success");
      NodeAssert.equal(f.action(id).payload_json, ticket.payload_json);
      NodeAssert.equal(JSON.parse(f.action(id).receipt_json).thinking_level, level);
    }
    NodeAssert.equal(NodeFS.existsSync(wsForbiddenWrite), false);
    const unknown = [];
    for (const mode of ["tool", "error", "hang"]) {
      setMode(mode);
      const id = sendTurn(e, turn("low", "low")),
        dir = f.job(id).workspace_path;
      const task = approveLive(e, id);
      if (mode === "hang") {
        await waitForReadyMarker(dir);
        e.cancel(id);
      }
      await task;
      await waitForNoTemp(dir);
      NodeAssert.equal(f.action(id).status, "outcome_unknown");
      NodeAssert.equal(f.action(id).receipt_json, null);
      unknown.push(id);
    }
    const changed = sendTurn(e, turn("high", "high"));
    NodeFS.writeFileSync(tokenFile, "different synthetic account");
    await approveLive(e, changed);
    NodeAssert.equal(f.job(changed).status, "blocked");
    NodeAssert.equal(ticketFor(e.s, changed).status, "revoked");
    await f.restart();
    for (const id of unknown) {
      NodeAssert.equal(f.job(id).status, "needs_verification");
      NodeAssert.equal(f.action(id).attempt_count, 1);
    }
  },
);
