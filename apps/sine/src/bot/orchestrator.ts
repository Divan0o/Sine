import { Coordinator, projectSummaries } from "./coordinator.ts";
import {
  revokeBotDeliveries,
  routeViews,
  referenceViews,
  recordOutput,
  flushForms,
  takeCard,
  releaseCard,
  liveDelivery,
} from "./forms.ts";
import { recoverTrials } from "./harness.ts";
import { attachExperience } from "./experience.ts";
import { runModel } from "./modelRun.ts";
import { applyDraft } from "./reflection.ts";
import { claimFolder, WorkspaceCleanup } from "./workspaces.ts";
import { botViews, pending, recent } from "./projections.ts";
import { updateUiSynth } from "./tracks.ts";
import type { JobCli } from "./cli.ts";
import { settle } from "./ledger.ts";
import { runCode, verifyApply, verifyMerge } from "./codeJob.ts";
import type { Projects } from "./worktree.ts";
import { escalate } from "./handoff.ts";
import { Seatbelt } from "./sandbox.ts";
import { Routines } from "./scheduler.ts";
import { skills } from "./skills.ts";
import { vault, propose, applyMemory } from "./memory.ts";
import { VaultWriters, markdownDigests, nativeExchange } from "./files.ts";
import { NodeCrypto } from "./platform.ts";
import * as DateTime from "effect/DateTime";
import type { BotSnapshot } from "@t3tools/contracts";
import { requestApproval, decide, type DecisionRequest } from "./approvals.ts";
import { validCheckpoint, saveCheckpoint } from "./checkpoint.ts";
import {
  actionsFor,
  authorized,
  botFor,
  editableBot,
  jobFor,
  isTrialJob,
  pinnedOwner,
  sameBinding,
  tier as effectiveTier,
  transition,
  type Job,
  type Provider,
} from "./domain.ts";
import { Executions } from "./executions.ts";
import { appendRunlog, readIsolated, writeIsolated } from "./files.ts";
import {
  badCheckpoint,
  hash,
  protocolUUID,
  invalid,
  need,
  stale,
  text,
  unavailable,
} from "./guards.ts";
import { BotStore } from "./store.ts";

export type Settings = {
  name: string;
  slug: string;
  provider: string;
  model: string;
  files: boolean;
  sandbox?: boolean | undefined;
  fanout?: number | undefined;
  thinking_level?: string | undefined;
  controlled?: boolean | undefined;
};
export type Dispatch = {
  thinking_level?: string | undefined;
  botId: string;
  prompt: string;
  key: string;
  depth?: number;
};
const nowISO = (t: number) => DateTime.formatIso(DateTime.makeUnsafe(t));
import { sweepAttachments } from "./attachments.ts";
export class BotEngine extends Executions {
  private readonly gitTasks = new Map<string, AbortController>();
  readonly sandbox = new Seatbelt();
  readonly cleanup = new WorkspaceCleanup();
  projects?: Projects;
  cli?: JobCli;
  grantCli(id: string) {
    need(this.cli && !JSON.parse(jobFor(this.s, id).scope_json).project, invalid);
    return this.cli.grant(id);
  }
  readonly coordinator = new Coordinator(this);
  readonly routines = new Routines(this);
  readonly liveText = new Map<string, { text: string; at: number }>();
  readonly previews = new Set<(jobId: string, value: string) => void>();
  stream(id: string, value: string) {
    const now = this.clock();
    if (this.closing || now - (this.liveText.get(id)?.at ?? 0) < 120) return;
    const j = jobFor(this.s, id);
    if (j.status !== "running" || isTrialJob(j)) return;
    // Previews are advisory. A rejected fragment cannot abort an in-flight delivery.
    let partial: string;
    try {
      partial = text(value, 32768, true);
    } catch {
      return;
    }
    this.liveText.set(id, { text: partial, at: now });
    for (const notify of this.previews) notify(id, partial);
  }
  private writers = new VaultWriters();
  exchangeMemory = nativeExchange();
  constructor(home: string, provider: Provider, clock = Date.now, build = "") {
    super(new BotStore(home, clock, build), provider, clock);
    this.s.onEnd = (id, status, now) => {
      const j = jobFor(this.s, id);
      this.coordinator.mark(j);
      if (
        status === "blocked" &&
        j.error_code === "project_wait" &&
        JSON.parse(j.scope_json).project === "I"
      ) {
        this.s.afterCommit(() => {
          this.release(id);
          this.cli?.revoke(id);
        });
        return;
      }
      recordOutput(this, id, status);
      if (status !== "completed") {
        const terminal = status === "cancelled" ? "cancelled" : "failed";
        const trial = this.s.get<{ trial_id: string }>(
          "UPDATE harness_trials SET status=?,updated_at=? WHERE root_job_id=? AND status IN ('queued','running') RETURNING trial_id",
          terminal,
          now,
          id,
        );
        if (trial) this.s.event("harness_trial", trial.trial_id, terminal, now);
        this.stopDescendants(id, now);
      }
      this.s.afterCommit(() => {
        if (status === "needs_verification") super.release(id);
        else this.release(id);
        if (status !== "needs_verification" && status !== "blocked") this.cleanup.enqueue(this, id);
        this.cli?.revoke(id);
      });
    };
  }
  updateUiSynth(input: unknown) {
    return updateUiSynth(this.s, input, this.clock);
  }
  private stopBot(id: string, now: number) {
    this.coordinator.revoke(id);
    revokeBotDeliveries(this, id);
    for (const { job_id } of this.s.all<Job>(
      "SELECT job_id FROM job_runs WHERE bot_id=? AND status IN ('queued','running','blocked','needs_approval')",
      id,
    )) {
      if (
        ["queued", "running", "blocked", "needs_approval"].includes(jobFor(this.s, job_id).status)
      )
        this.stop(job_id, now);
    }
  }
  setStatus(input: { botId: string; generation: number; status: string }) {
    const { botId, generation, status } = input;
    need(["active", "paused", "archived"].includes(status), invalid);
    this.s.tx(() => {
      const previous = editableBot(this.s, botId);
      need(previous.auth_generation === generation, stale);
      if (previous.status === status) return;
      const now = this.clock();
      if (status === "archived") {
        this.stopBot(botId, now);
        this.s.run("UPDATE bots SET evo_enabled=0 WHERE bot_id=?", botId);
      }
      if (status === "active") this.routines.resetSlots(botId, now);
      else this.routines.clearWaiting(botId);
      this.s.run("UPDATE bots SET status=?,updated_at=? WHERE bot_id=?", status, now, botId);
      this.s.event("bot", botId, status, now);
    });
    this.routines.sync();
    if (status === "active") {
      for (const { root } of this.s.all<{ root: string }>(
        "SELECT root FROM project_runs WHERE paused=0 AND state NOT IN ('completed','failed','cancelled') AND EXISTS(SELECT 1 FROM json_each(config,'$.pins') WHERE key=?)",
        botId,
      ))
        this.coordinator.resume(root);
    }
    return botId;
  }
  reconnectBot(id: string, generation: number) {
    const b = editableBot(this.s, id);
    const binding = this.provider.binding(b.provider_id, b.model_id);
    need(
      binding &&
        binding.model_id === b.model_id &&
        binding.provider_id === b.provider_id &&
        sameBinding(binding, binding),
      unavailable,
    );
    this.s.tx(() => {
      need(botFor(this.s, id).auth_generation === generation, stale);
      if (sameBinding(b, binding)) return;
      const now = this.clock();
      this.stopBot(id, now);
      this.s.run(
        "UPDATE bots SET connection_stamp=?, account_stamp=?,auth_generation=auth_generation+1, auto_trigger_enabled=0,evo_enabled=0,auto_trigger_meta=?,updated_at=? WHERE bot_id=?",
        binding.connection_stamp,
        binding.account_stamp,
        JSON.stringify({
          operator: "system_revoke",
          scope: id,
          effective_at: now,
          queued_job_policy: "cancel_queued",
        }),
        now,
        id,
      );
      this.s.run("UPDATE bot_routines SET enabled=0,paused_reason='revoked' WHERE bot_id=?", id);
      this.routines.clearWaiting(id);
      this.s.event("bot", id, "reconnected", now);
    });
    this.routines.sync();
    return id;
  }
  configure(
    input: Settings,
    id?: string,
    generation?: number,
    quick?: {
      role: "standard" | "worker";
      parent: string;
      look: object;
      key: string;
      fingerprint: string;
    },
  ) {
    const s = this.s;
    const name = text(input.name, 60);
    const slug = text(input.slug, 48);
    const model = text(input.model, 100);
    need(
      /^[a-z0-9][a-z0-9_-]*$/u.test(slug) &&
        typeof input.files === "boolean" &&
        /^[a-zA-Z0-9][\w.-]*$/u.test(model),
      invalid,
    );
    const current = id ? botFor(s, id) : undefined;
    need(["codex", "antigravity"].includes(input.provider), invalid);
    if (current) {
      need(
        input.provider === current.provider_id &&
          model === current.model_id &&
          (input.thinking_level === undefined || input.thinking_level === current.thinking_level),
        invalid,
      );
    }
    const binding = this.provider.binding(input.provider, model);
    need(
      binding &&
        binding.provider_id === input.provider &&
        binding.model_id === model &&
        sameBinding(current ?? binding, binding),
      unavailable,
    );
    const limit =
      input.fanout ?? (id ? JSON.parse(botFor(s, id).budget_json).fanout : undefined) ?? 4;
    need(
      Number.isInteger(limit) && limit >= 1 && limit <= 8 && (!input.sandbox || input.files),
      invalid,
    );
    need(!input.controlled || (input.files && !input.sandbox), invalid);
    const tier = input.controlled
      ? "L2_CONTROLLED"
      : input.sandbox
        ? "L1B_SANDBOX_EXEC"
        : input.files
          ? "L1A_FILE_IO"
          : "L0_READONLY";
    const cap = JSON.stringify({ fileIO: input.files });
    const botId = id ?? NodeCrypto.randomUUID();
    s.tx(() => {
      const now = this.clock();
      const thinking = input.thinking_level ?? (id ? botFor(s, id).thinking_level : "medium");
      need(["low", "medium", "high", "xhigh"].includes(thinking), invalid);
      if (id) {
        const b = botFor(s, id);
        need(generation === b.auth_generation, stale);
        const revoke =
          b.slug !== slug ||
          b.autonomy_tier !== tier ||
          (JSON.parse(b.budget_json).fanout ?? 4) !== limit ||
          !sameBinding(b, binding);
        if (revoke) {
          s.run(
            "UPDATE bots SET auto_trigger_enabled=0,evo_enabled=0,auto_trigger_meta=? WHERE bot_id=?",
            JSON.stringify({
              operator: "system_revoke",
              scope: id,
              effective_at: now,
              queued_job_policy: "cancel_queued",
            }),
            id,
          );
          s.run("UPDATE bot_routines SET enabled=0,paused_reason='revoked' WHERE bot_id=?", id);
          this.routines.clearWaiting(id);
          this.stopBot(id, now);
        }
        s.run(
          "UPDATE bots SET display_name=?,slug=?,provider_id=?,model_id=?,connection_stamp=?,account_stamp=?,autonomy_tier=?,capability_json=?,auth_generation=auth_generation+?,updated_at=? WHERE bot_id=?",
          name,
          slug,
          input.provider,
          model,
          binding.connection_stamp,
          binding.account_stamp,
          tier,
          cap,
          Number(revoke),
          now,
          id,
        );
      } else {
        const allocated = s.createVault(botId, slug, quick?.parent);
        s.run(
          `INSERT INTO bots(bot_id,role,slug,display_name,status,vault_dir_rel,vault_identity,provider_id,model_id,connection_stamp,account_stamp,autonomy_tier,capability_json,budget_json,created_at,updated_at)
         VALUES(?,?,?,?,'active',?,?,?,?,?,?,?,?,'{"turns":1}',?,?)`,
          botId,
          quick?.role ?? "standard",
          slug,
          name,
          allocated.name,
          allocated.identity,
          input.provider,
          model,
          binding.connection_stamp,
          binding.account_stamp,
          tier,
          cap,
          now,
          now,
        );
      }
      s.run(
        "UPDATE bots SET thinking_level=?,budget_json=json_set(budget_json,'$.fanout',?) WHERE bot_id=?",
        thinking,
        limit,
        botId,
      );
      if (quick) {
        s.run("INSERT INTO bot_creations VALUES(?,?,?)", quick.key, botId, quick.fingerprint);
        s.run("INSERT INTO bot_folders VALUES(?,?)", botId, quick.parent);
        s.run("UPDATE bots SET ui_synth_json=? WHERE bot_id=?", JSON.stringify(quick.look), botId);
      }
      s.event("bot", botId, id ? "updated" : "created", now);
    });
    this.routines.sync();
    return botId;
  }
  dispatch(input: Dispatch, mobile?: { deviceId: string; check: () => void }) {
    const s = this.s;
    const depth = input.depth ?? 0;
    need(Number.isInteger(depth) && depth >= 0 && depth <= 2, "任务层级超出限制。");
    need(depth === 0 && protocolUUID(input.key), invalid);
    const id = s.tx(() => {
      if (!mobile) return this.enqueue(input);
      mobile.check();
      need(botFor(s, input.botId).status === "active", invalid);
      const key = "mobile:" + hash(mobile.deviceId + ":" + input.key);
      return this.enqueue({ ...input, key }, null, "mobile_pwa");
    });
    this.begin(id);
    return id;
  }
  proposeMemory(jobId: string, addition: string) {
    const s = this.s;
    return s.tx(() => {
      const source = jobFor(s, jobId);
      need(
        !JSON.parse(source.scope_json).project &&
          effectiveTier(s, source) !== "L0_READONLY" &&
          source.status === "completed" &&
          authorized(s, source, this.provider),
        invalid,
      );
      const id = this.enqueue({
        botId: source.bot_id,
        prompt: addition,
        key: NodeCrypto.randomUUID(),
      });
      transition(s, jobFor(s, id), "running", this.clock());
      propose(s, jobFor(s, id), this.clock());
      return id;
    });
  }
  enqueue(input: Dispatch, routineId: string | null = null, source = "desktop_chat") {
    const s = this.s;
    need(s.db.isTransaction, invalid);
    const owner = botFor(s, input.botId);
    need(
      owner.role !== "worker" || (!routineId && (source === "handoff" || source === "cli")),
      invalid,
    );
    const prompt = text(input.prompt, 4096, true);

    const old = s.get<Job>("SELECT * FROM job_runs WHERE idempotency_key=?", input.key);
    if (old) {
      need(
        !isTrialJob(old) &&
          old.bot_id === input.botId &&
          old.input_prompt === prompt &&
          (input.thinking_level === undefined || old.thinking_level === input.thinking_level),
        invalid,
      );
      return old.job_id;
    }
    const b = owner;
    need(b.status === "active" && ["codex", "antigravity"].includes(b.provider_id), invalid);
    const choices = this.provider.efforts?.(b.provider_id, b.model_id);
    const effort =
      input.thinking_level ??
      (choices && !choices.includes(b.thinking_level) ? "default" : b.thinking_level);
    need(
      ["low", "medium", "high", "xhigh", "default"].includes(effort) &&
        (effort === "default" || !choices || choices.includes(effort)),
      invalid,
    );
    const now = this.clock(),
      id = NodeCrypto.randomUUID();
    const { target: path, pin } = claimFolder(this, s.vault(b), id);
    s.run(
      `INSERT INTO job_runs(job_id,bot_id,routine_id,root_job_id,depth,thread_id,trigger_source,idempotency_key,status,title,input_prompt,objective_digest,workspace_mode,workspace_path,workspace_pin,auth_generation,provider_id,model_id,connection_stamp,account_stamp,created_at,updated_at,thinking_level)
       VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?,'task_folder',?,?,?,?,?,?,?,?,?,?)`,
      id,
      b.bot_id,
      routineId,
      id,
      0,
      NodeCrypto.randomUUID(),
      source,
      input.key,
      b.display_name,
      prompt,
      hash(prompt),
      path,
      pin,
      b.auth_generation,
      b.provider_id,
      b.model_id,
      b.connection_stamp,
      b.account_stamp,
      now,
      now,
      effort,
    );
    s.event("job", id, "queued", now);
    return id;
  }
  begin(id: string) {
    const s = this.s;
    const staged = s.tx(() => {
      const j = jobFor(s, id);
      if (j.status !== "queued" || isTrialJob(j) || this.coordinator.paused(j)) return;
      const now = this.clock();
      if (!liveDelivery(s, j) || !authorized(s, j, this.provider)) {
        transition(s, j, "blocked", now, "binding");
        return;
      }
      // A reproduction of an approved artefact has no provider step. It
      // gets its own checkout, lease and independent apply/check tickets.
      if (j.workspace_mode === "git_worktree" && JSON.parse(j.scope_json).verificationOf) {
        transition(s, j, "running", now);
        saveCheckpoint(s, jobFor(s, id));
        s.afterCommit(() => this.schedule(id));
        return;
      }
      if (
        !JSON.parse(j.scope_json).project &&
        !s.get("SELECT 1 FROM task_numbers WHERE job_id=? AND body_only=1", id)
      )
        attachExperience(s, j);
      transition(s, j, "running", now);
      const running = jobFor(s, id);
      requestApproval(s, running, now);
      return running;
    });
    if (
      staged &&
      !JSON.parse(staged.scope_json).experience &&
      !JSON.parse(staged.scope_json).project &&
      !JSON.parse(staged.scope_json).delivery
    ) {
      try {
        this.prepare(staged);
      } catch {
        this.block(id);
      }
    }
  }
  stop(id: string, now: number) {
    const s = this.s;
    const j = jobFor(s, id);
    need(["queued", "running", "needs_approval", "blocked"].includes(j.status), stale);
    const active = actionsFor(s, id).find((a) => a.status === "executing");
    if (active?.action_kind === "harness.probe" && isTrialJob(j)) {
      need(
        s.run(
          "UPDATE action_executions SET status='cancelled',updated_at=? WHERE action_id=? AND status='executing'",
          now,
          active.action_id,
        ) === 1,
        stale,
      );
      s.event("action", active.action_id, "cancelled", now);
      transition(s, j, "cancelled", now);
    } else if (active) {
      need(settle(s, j, active, now, null, false, "interrupted"), stale);
      s.afterCommit(() => this.release(id));
      transition(s, j, "needs_verification", now, "unknown");
    } else transition(s, j, "cancelled", now);
    s.run(
      "UPDATE approval_tickets SET status='revoked',decided_at=?,decided_via='system_revoke' WHERE job_id=? AND status='pending'",
      now,
      id,
    );
    s.run(
      "UPDATE action_executions SET status='cancelled',updated_at=? WHERE job_id=? AND status='pending_exec'",
      now,
      id,
    );
  }
  override release(id: string) {
    this.liveText.delete(id);
    this.gitTasks.get(id)?.abort();
    this.sandbox.stop(id);
    super.release(id);
  }
  stopDescendants(id: string, now: number) {
    this.s.run(
      "UPDATE form_deliveries SET state='revoked' WHERE state='pending' AND submission_id IN (SELECT id FROM form_submissions WHERE parent_id=?)",
      id,
    );
    this.s.run("UPDATE form_outbox SET state='blocked' WHERE job_id=? AND state='ready'", id);
    // Descend through an already-completed intermediary as well. Each stop
    // cascades to the next level while the same immediate transaction is open.
    for (const child of this.s.all<Job>(
      "SELECT job_id,status FROM job_runs WHERE parent_job_id=? AND depth=(SELECT depth+1 FROM job_runs WHERE job_id=?)",
      id,
      id,
    )) {
      if (["queued", "running", "blocked", "needs_approval"].includes(child.status))
        this.stop(child.job_id, now);
      else this.stopDescendants(child.job_id, now);
    }
  }
  cancel(id: string) {
    this.s.tx(() => {
      const job = jobFor(this.s, id);
      if (JSON.parse(job.scope_json).project) {
        this.coordinator.stop(job.root_job_id, "cancelled");
        return;
      }
      if (job.status === "completed" && !isTrialJob(job)) {
        need(
          this.s.get(
            "SELECT 1 FROM form_submissions WHERE parent_id=? UNION SELECT 1 FROM job_runs WHERE parent_job_id=?",
            id,
            id,
          ),
          stale,
        );
        this.stopDescendants(id, this.clock());
        this.s.event("job", id, "descendants_stopped", this.clock());
        return;
      }
      this.stop(isTrialJob(job) ? job.root_job_id : id, this.clock());
    });
  }
  block(id: string) {
    const s = this.s;
    s.tx(() => {
      const j = jobFor(s, id);
      if (j.status === "running" || j.status === "needs_approval" || j.status === "queued") {
        const now = this.clock();
        s.run(
          "UPDATE approval_tickets SET status='revoked',decided_at=?,decided_via='system_revoke' WHERE job_id=? AND status='pending'",
          now,
          id,
        );
        transition(s, j, "blocked", now, "checkpoint");
      }
    });
  }
  decide(input: DecisionRequest) {
    const result = decide(this.s, this.provider, input, this.clock);
    if (result.outcome === "approved") this.schedule(result.jobId);
    return result;
  }
  finish(j: Job) {
    const s = this.s;
    const actions = actionsFor(s, j.job_id).filter((a) => a.status !== "cancelled");
    if (
      !actions.length ||
      !actions.every((a) => a.status === "confirmed_success" || a.status === "confirmed_failed")
    )
      return;
    const failed = actions.some((a) => a.status === "confirmed_failed");
    const receipt = JSON.parse(actions.at(-1)!.receipt_json ?? "null");
    need(receipt?.id, invalid);
    const b = botFor(s, j.bot_id);
    const reply = receipt.reply ? text(receipt.reply, 32768, true) : null;
    const omitted = receipt.artifact === "filtered" || receipt.artifact === "oversized";
    const artifacts = [];
    if (!failed && effectiveTier(s, j) !== "L0_READONLY") {
      if (reply && !omitted) {
        const digest = writeIsolated(j.workspace_path, "result.md", reply);
        need(hash(readIsolated(j.workspace_path, "result.md")) === digest, invalid);
        artifacts.push({ name: "result.md", digest });
      }
      if (!s.get("SELECT 1 FROM runlog_entries WHERE job_id=?", j.job_id)) {
        const entry =
          nowISO(j.created_at) +
          " " +
          j.trigger_source +
          " " +
          (reply && !omitted
            ? "result.md"
            : actions.at(-1)?.action_kind === "memory.append"
              ? "MEMORY.md"
              : j.workspace_mode === "git_worktree"
                ? actions.at(-1)?.action_kind === "worktree.merge"
                  ? "已合并改动"
                  : "隔离检查完成"
                : "已核对");
        const digest = appendRunlog(s.vault(b), j.job_id, entry);
        s.run(
          "INSERT INTO runlog_entries VALUES(?,?,?,?,?)",
          j.job_id,
          j.bot_id,
          j.trigger_source,
          digest,
          this.clock(),
        );
      }
    }
    s.run(
      "UPDATE job_runs SET summary_md=?, artifacts_json=? WHERE job_id=?",
      reply,
      JSON.stringify(artifacts),
      j.job_id,
    );
    transition(s, j, failed ? "failed" : "completed", this.clock(), failed ? "provider" : null);
  }
  async verifyJob(
    id: string,
    action: string,
    attempt: number,
    choice: string,
    signal: AbortSignal,
  ) {
    const a = actionsFor(this.s, id).at(-1);
    need(
      a && a.action_id === action && a.attempt_count === attempt && a.status === "outcome_unknown",
      stale,
    );
    if (JSON.parse(jobFor(this.s, id).scope_json).project)
      need(
        choice === "abort" ||
          (choice === "completed" && ["worktree.apply", "worktree.merge"].includes(a.action_kind)),
        stale,
      );
    if (a.action_kind === "worktree.merge" && choice === "completed") {
      await verifyMerge(this, a, signal);
    } else if (
      a.action_kind === "worktree.apply" &&
      (choice === "completed" || choice === "resend")
    ) {
      await verifyApply(this, a, signal, choice);
    } else this.verify(id, action, attempt, choice);
    this.schedule(id);
  }
  async drive(id: string) {
    const s = this.s;
    const job = jobFor(s, id);
    if (job.workspace_mode === "git_worktree") {
      const controller = new AbortController();
      this.gitTasks.set(id, controller);
      try {
        return await runCode(this, id, controller.signal);
      } finally {
        this.gitTasks.delete(id);
      }
    }
    const last = actionsFor(s, id).at(-1);
    if (last?.action_kind === "handoff_escalation" && job.status === "running") {
      escalate(this, job, last);
      return;
    }
    const trial = isTrialJob(job);
    if (trial || last?.action_kind === "memory.append") {
      if (job.status !== "running" || !last || (trial && job.depth !== 0)) return;
      if (trial && last.action_kind === "harness.authorize") return runModel(this, last);
      const file = last.action_kind === "experience.append" || last.action_kind === "memory.append";
      need(
        last.ticket_id &&
          (file || last.action_kind === "skill.draft" || last.action_kind === "routine.prompt"),
        invalid,
      );
      await this.writers.write(vault(s, job), async () => {
        if (this.closing || jobFor(s, id).status !== "running") return;
        if (last.status !== "confirmed_success") {
          if (file) await this.exchangeMemory.prepare();
          if (this.closing || jobFor(s, id).status !== "running") return;
          const applied = file
            ? applyMemory(s, this.provider, last, this.clock(), this.exchangeMemory.exchange)
            : applyDraft(this, last);
          if (!applied) return;
        }
        this.complete(id);
      });
      return;
    }
    for (const a of actionsFor(s, id)) {
      if (a.status === "executing" || a.status === "outcome_unknown") await this.recoverAction(a);
      if (this.closing) return;
      const j = jobFor(s, id);
      if (j.status !== "running") return;
      if (!authorized(s, j, this.provider) || !validCheckpoint(s, j)) {
        this.block(id);
        return;
      }
      if (a.status === "pending_exec") await this.execute(id);
      if (this.closing) return;
      const current = actionsFor(s, id).find((row) => row.action_id === a.action_id);
      if (current?.status === "confirmed_failed") {
        s.tx(() => transition(s, jobFor(s, id), "failed", this.clock(), "provider"));
        return;
      }
      if (current?.status !== "confirmed_success") return;
    }
    await this.finishJob(job);
  }
  async finishJob(job: Job) {
    await this.writers.write(vault(this.s, job), () => {
      if (!this.closing) this.complete(job.job_id);
    });
  }
  private complete(id: string) {
    const s = this.s;
    s.tx(() => {
      const j = jobFor(s, id);
      if (j.status !== "running") return;
      if (!authorized(s, j, this.provider) || !validCheckpoint(s, j))
        transition(s, j, "blocked", this.clock(), "checkpoint");
      else if (isTrialJob(j)) {
        // Preserve the adopted output. Trials never publish ordinary
        // provider artifacts or append a RUNLOG as a side effect.
        need(actionsFor(s, id).at(-1)?.status === "confirmed_success", stale);
        transition(s, j, "completed", this.clock());
      } else this.finish(j);
    });
  }
  schedule(id: string) {
    if (this.closing) return;
    const current = this.active.get(id);
    if (current) {
      // An operator can finish verification while a read-only lookup is pending.
      void current.then(() => {
        if (!this.closing) this.schedule(id);
      });
      return;
    }
    const task = Promise.resolve()
      .then(() => {
        if (this.closing) return;
        const job = jobFor(this.s, id);
        if (!this.coordinator.acquire(job)) return;
        if (job.status === "running" && !takeCard(this, job)) return;
        return this.drive(id);
      })
      .catch(() => {
        if (this.closing) return;
        // Keep a claimed action recoverable even if receipt persistence failed.
        try {
          const executing = actionsFor(this.s, id).find((a) => a.status === "executing");
          if (executing) this.record(executing);
          else this.block(id);
        } catch {
          // The last durable state remains authoritative on next open.
          this.release(id);
        }
      })
      .finally(() => {
        this.active.delete(id);
        releaseCard(this, id);
        this.coordinator.free(id);
      });
    this.active.set(id, task);
  }
  nextAttachmentSweep = 0;
  tick() {
    let failed = false;
    try {
      this.cli?.sweep();
      if (this.clock() >= this.nextAttachmentSweep) {
        sweepAttachments(this.s, this.clock());
        this.nextAttachmentSweep = this.clock() + 60_000;
      }
      flushForms(this);
    } catch {
      failed = true;
    }
    const s = this.s;
    const now = this.clock();
    for (const j of s.all<Job>("SELECT * FROM job_runs WHERE status='needs_approval'")) {
      try {
        const expired = s.tx(() => {
          if (
            !s.run(
              "UPDATE approval_tickets SET status='expired',decided_at=?,decided_via='system_timeout' WHERE job_id=? AND status='pending' AND expires_at<=?",
              now,
              j.job_id,
              now,
            )
          )
            return false;
          if (!this.coordinator.expire(j)) transition(s, j, "expired", now);
          return true;
        });
        if (!expired && now - j.updated_at > 60_000) this.suspend(j.job_id);
      } catch {
        failed = true;
      }
    }
    need(!failed, badCheckpoint);
  }
  recover() {
    this.s.run("DELETE FROM card_leases");
    recoverTrials(this);
    this.coordinator.recover();
    this.tick();
    for (const j of this.s.all<Job>(
      "SELECT * FROM job_runs WHERE status IN ('queued','running','needs_approval','needs_verification')",
    )) {
      if (j.status === "queued") this.begin(j.job_id);
      else if (j.status === "needs_approval") {
        const awaitingConsent =
          isTrialJob(j) &&
          this.s.get(
            "SELECT 1 FROM harness_trials WHERE root_job_id=? AND engine='model' AND status='queued'",
            j.job_id,
          );
        const bound = awaitingConsent
          ? pinnedOwner(this.s, j)
          : authorized(this.s, j, this.provider);
        if (!bound || !validCheckpoint(this.s, j)) this.block(j.job_id);
      } else this.schedule(j.job_id);
    }
  }
  trackSnapshot() {
    return this.s.tx(() => ({ ...this.s.cursor(), data: this.snapshot() }));
  }
  snapshot(): typeof BotSnapshot.Type {
    const s = this.s;
    return {
      projects: projectSummaries(this),
      routes: [...routeViews(s), ...referenceViews(s)],
      routines: this.routines.list(),
      skills: skills(s).map(({ id, botId, title }) => ({ id, botId, title })),
      ...recent(s, this.liveText),
      bots: botViews(s),
      tickets: pending(s, this.clock()),
    };
  }
  revokeByJob(jobId: string, ticketId: string) {
    const s = this.s;
    s.tx(() => {
      const now = this.clock();
      need(
        s.get(
          "SELECT 1 FROM approval_tickets WHERE job_id=? AND ticket_id=? AND status='pending' AND expires_at>?",
          jobId,
          ticketId,
          now,
        ) && jobFor(s, jobId).status === "needs_approval",
        stale,
      );
      this.stop(jobId, now);
    });
  }
  async syncMarkdownFiles(id: string, generation: number) {
    const s = this.s;
    const resolve = () => {
      const b = botFor(s, id);
      need(
        b.auth_generation === generation &&
          b.status === "active" &&
          b.autonomy_tier !== "L0_READONLY",
        stale,
      );
      return s.vault(b);
    };
    const path = resolve();
    await this.writers.write(path, () =>
      s.tx(() => {
        need(resolve() === path, stale);
        const { soul, memory } = markdownDigests(path);
        if (
          s.run(
            "UPDATE bots SET soul_sha256=?,memory_sha256=?,updated_at=? WHERE bot_id=? AND (soul_sha256 IS NOT ? OR memory_sha256 IS NOT ?)",
            soul,
            memory,
            this.clock(),
            id,
            soul,
            memory,
          )
        )
          s.event("bot", id, "markdown_synced", this.clock());
      }),
    );
  }
  close() {
    if (!this.s.db.isOpen) return;
    this.closing = true;
    for (const id of this.workers.keys()) this.release(id);
    this.routines.close();
    for (const controller of this.gitTasks.values()) controller.abort();
    this.coordinator.close();
    this.cleanup.close();
    this.sandbox.close();
    this.cli?.close();
    try {
      this.s.checkpoint();
    } finally {
      this.s.db.close();
    }
  }
}
