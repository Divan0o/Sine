import { isRemoved } from "./domain.ts";
import { cancellation } from "./cancelPreview.ts";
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
  SHA256,
  badCheckpoint,
  hash,
  protocolUUID,
  invalid,
  need,
  sameDigest,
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
  private hasUnrevoked(botId: string) {
    const b = botFor(this.s, botId);
    return (
      b.auto_trigger_enabled !== 0 ||
      b.evo_enabled !== 0 ||
      !!this.s.get("SELECT 1 FROM bot_routines WHERE bot_id=? AND enabled=1 LIMIT 1", botId) ||
      !!this.s.get(
        `SELECT 1 FROM card_edges r JOIN task_cards c ON c.card_id IN (r.source_id,r.target_id)
         WHERE c.bot_id=? AND r.enabled=1 LIMIT 1`,
        botId,
      ) ||
      !!this.s.get(
        `SELECT 1 FROM form_deliveries d JOIN card_edges r ON r.edge_id=d.edge_id
         JOIN task_cards c ON c.card_id IN (r.source_id,r.target_id)
         WHERE c.bot_id=? AND d.state='pending' LIMIT 1`,
        botId,
      ) ||
      !!this.s.get(
        "SELECT 1 FROM job_runs WHERE bot_id=? AND status IN ('queued','running','blocked','needs_approval') LIMIT 1",
        botId,
      ) ||
      !!this.s.get(
        "SELECT 1 FROM approval_tickets WHERE bot_id=? AND status='pending' LIMIT 1",
        botId,
      ) ||
      !!this.s.get(
        "SELECT 1 FROM project_runs WHERE state NOT IN ('completed','failed','cancelled') AND EXISTS (SELECT 1 FROM json_each(config,'$.pins') p WHERE p.key=?) LIMIT 1",
        botId,
      )
    );
  }
  private stopBot(id: string, now: number) {
    this.coordinator.revoke(id);
    revokeBotDeliveries(this, id);
    this.s.run(
      `UPDATE form_deliveries SET state='revoked'
       WHERE state='pending' AND edge_id IN (
         SELECT r.edge_id FROM card_edges r JOIN task_cards c
         ON c.card_id IN (r.source_id,r.target_id) WHERE c.bot_id=?
       )`,
      id,
    );
    this.s.run(
      "UPDATE form_outbox SET state='blocked' WHERE state='ready' AND job_id IN (SELECT job_id FROM job_runs WHERE bot_id=?)",
      id,
    );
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
  private revokeBot(id: string, now: number, bumpGeneration: boolean, disableEdges = false) {
    this.stopBot(id, now);
    if (disableEdges) {
      this.s.run(
        `UPDATE card_edges SET enabled=0
         WHERE enabled=1 AND (source_id IN (SELECT card_id FROM task_cards WHERE bot_id=?)
           OR target_id IN (SELECT card_id FROM task_cards WHERE bot_id=?))`,
        id,
        id,
      );
    }
    this.s.run(
      `UPDATE bots SET auto_trigger_enabled=0,evo_enabled=0,auto_trigger_meta=?,
       auth_generation=auth_generation+? WHERE bot_id=?`,
      JSON.stringify({
        operator: "system_revoke",
        scope: id,
        effective_at: now,
        queued_job_policy: "cancel_queued",
      }),
      Number(bumpGeneration),
      id,
    );
    this.s.run("UPDATE bot_routines SET enabled=0,paused_reason='revoked' WHERE bot_id=?", id);
    this.routines.clearWaiting(id);
    this.s.afterCommit(() => this.reconcileOrigins());
  }

  // The authorization checks at acceptance, approval and claim are synchronous.
  // Sweep stale UI state separately, outside the revocation write lock. Coalesce
  // bursts and never cancel unrelated jobs for transient provider unavailability.
  private reconciliation?: NodeJS.Immediate | undefined;
  private reconcileOrigins(jobAfter = 0, deliveryAfter = 0) {
    if (this.reconciliation) clearImmediate(this.reconciliation);
    this.reconciliation = setImmediate(() => {
      this.reconciliation = undefined;
      if (this.closing || !this.s.db.isOpen) return;
      const { s } = this;
      const batch = 12;
      const revoked = (id: string) => {
        let stalePin = false;
        authorized(s, jobFor(s, id), this.provider, () => {
          stalePin = true;
        });
        return stalePin;
      };
      try {
        const jobs = s.all<{ cursor: number; job_id: string }>(
          `SELECT rowid cursor,job_id FROM job_runs WHERE rowid>?
           AND status IN ('needs_approval','running','queued') ORDER BY rowid LIMIT ?`,
          jobAfter,
          batch,
        );
        const deliveries = s.all<{ cursor: number; id: string; origin: string }>(
          `SELECT d.rowid cursor,d.id,f.origin FROM form_deliveries d
           JOIN form_submissions f ON f.id=d.submission_id
           WHERE d.state='pending' AND d.rowid>? ORDER BY d.rowid LIMIT ?`,
          deliveryAfter,
          batch,
        );
        for (const j of jobs) {
          if (!revoked(j.job_id)) continue;
          s.tx(() => {
            if (["queued", "running", "needs_approval"].includes(jobFor(s, j.job_id).status))
              this.stop(j.job_id, this.clock());
          });
        }
        for (const d of deliveries) {
          if (!revoked(d.origin)) continue;
          s.tx(() => {
            if (
              s.run(
                "UPDATE form_deliveries SET state='revoked',reason='授权已变化' WHERE id=? AND state='pending'",
                d.id,
              )
            )
              s.event("workbench", d.id, "revoked", this.clock());
          });
        }
        if (jobs.length === batch || deliveries.length === batch)
          this.reconcileOrigins(
            jobs.at(-1)?.cursor ?? jobAfter,
            deliveries.at(-1)?.cursor ?? deliveryAfter,
          );
      } catch {
        // Authorization never relies on sweep completion. Recovery rechecks durable pins.
      }
    }).unref();
  }
  private removalImpact(botId: string) {
    const b = botFor(this.s, botId);
    need(!isRemoved(this.s, botId), stale);
    const jobRows = this.s.all<{
      job_id: string;
      status: string;
      auth_generation: number;
      updated_at: number;
    }>(
      "SELECT job_id,status,auth_generation,updated_at FROM job_runs WHERE bot_id=? ORDER BY job_id",
      botId,
    );
    const edgeRows = this.s.all<{
      edge_id: string;
      source_id: string;
      target_id: string;
      enabled: number;
      revision: number;
      mode: string;
      auto_submit: number;
      source_gen: number;
      target_gen: number;
    }>(
      `SELECT DISTINCT r.edge_id,r.source_id,r.target_id,r.enabled,r.revision,r.mode,r.auto_submit,r.source_gen,r.target_gen
       FROM card_edges r JOIN task_cards c ON c.card_id IN (r.source_id,r.target_id)
       WHERE c.bot_id=? ORDER BY r.edge_id`,
      botId,
    );
    const routineRows = this.s.all<{
      routine_id: string;
      enabled: number;
      auth_generation: number;
      paused_reason: string | null;
      updated_at: number;
    }>(
      "SELECT routine_id,enabled,auth_generation,paused_reason,updated_at FROM bot_routines WHERE bot_id=? ORDER BY routine_id",
      botId,
    );
    const projectRows = this.s.all<{
      root: string;
      state: string;
      revision: number;
      paused: number;
    }>(
      "SELECT root,state,revision,paused FROM project_runs WHERE state NOT IN ('completed','failed','cancelled') AND EXISTS (SELECT 1 FROM json_each(config,'$.pins') p WHERE p.key=?) ORDER BY root",
      botId,
    );
    const pendingTickets = this.s.all<{
      ticket_id: string;
      job_id: string;
      status: string;
      auth_generation: number;
      expires_at: number;
    }>(
      "SELECT ticket_id,job_id,status,auth_generation,expires_at FROM approval_tickets WHERE bot_id=? AND status='pending' ORDER BY ticket_id",
      botId,
    );
    const pendingDeliveries = this.s.all<{
      id: string;
      edge_id: string;
      edge_rev: number;
      target_id: string;
      card_rev: number;
      state: string;
    }>(
      `SELECT DISTINCT d.id,d.edge_id,d.edge_rev,d.target_id,d.card_rev,d.state
       FROM form_deliveries d JOIN card_edges r ON r.edge_id=d.edge_id
       JOIN task_cards c ON c.card_id IN (r.source_id,r.target_id)
       WHERE c.bot_id=? AND d.state='pending' ORDER BY d.id`,
      botId,
    );
    const actionRows = this.s.all<{
      action_id: string;
      job_id: string;
      status: string;
      attempt_count: number;
      updated_at: number;
    }>(
      "SELECT action_id,job_id,status,attempt_count,updated_at FROM action_executions WHERE bot_id=? AND status IN ('pending_exec','executing','outcome_unknown') ORDER BY action_id",
      botId,
    );
    const linkRows = this.s.all<{ upstream: string; downstream: string }>(
      "SELECT DISTINCT l.upstream,l.downstream FROM task_links l JOIN job_runs j ON j.job_id IN (l.upstream,l.downstream) WHERE j.bot_id=? ORDER BY l.upstream,l.downstream",
      botId,
    );
    const digest = hash(
      JSON.stringify([
        b.bot_id,
        b.status,
        b.auth_generation,
        b.provider_id,
        b.model_id,
        b.connection_stamp,
        b.account_stamp,
        b.autonomy_tier,
        b.auto_trigger_enabled,
        b.evo_enabled,
        b.role,
        b.budget_json,
        jobRows,
        edgeRows,
        routineRows,
        projectRows,
        pendingTickets,
        pendingDeliveries,
        actionRows,
        linkRows,
      ]),
    );
    return {
      digest,
      jobs: jobRows.length,
      edges: edgeRows.filter((r) => r.enabled === 1).length,
      routines: routineRows.filter((r) => r.enabled === 1).length,
      projects: projectRows.length,
      pending: pendingTickets.length + pendingDeliveries.length,
      unknown: actionRows.filter((a) => a.status === "executing" || a.status === "outcome_unknown")
        .length,
    };
  }
  previewRemoval(botId: string) {
    return this.s.tx(() => this.removalImpact(botId));
  }
  removeBot(botId: string, generation: number, expected: string) {
    need(typeof expected === "string" && SHA256.test(expected), invalid);
    this.s.tx(() => {
      const impact = this.removalImpact(botId);
      need(
        botFor(this.s, botId).auth_generation === generation && sameDigest(impact.digest, expected),
        stale,
      );
      const now = this.clock();
      this.revokeBot(botId, now, true, true);
      this.s.run("UPDATE bots SET status='archived',updated_at=? WHERE bot_id=?", now, botId);
      this.s.run("INSERT INTO removed_bots(bot_id,removed_at) VALUES(?,?)", botId, now);
      this.s.event("bot", botId, "removed", now);
    });
    this.routines.sync();
    return botId;
  }
  setStatus(input: { botId: string; generation: number; status: string }) {
    const { botId, generation, status } = input;
    need(["active", "paused", "archived"].includes(status), invalid);
    this.s.tx(() => {
      need(!isRemoved(this.s, botId), stale);
      const previous = editableBot(this.s, botId);
      need(previous.auth_generation === generation, stale);
      if (previous.status === "archived" && status === "active") need(false, invalid);
      const unrevoked = previous.status === "archived" && this.hasUnrevoked(botId);
      if (previous.status === status && !unrevoked) return;
      const now = this.clock();
      if (status === "archived" || unrevoked) this.revokeBot(botId, now, true, true);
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
    need(!isRemoved(this.s, id), stale);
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
      need(!isRemoved(this.s, id) && botFor(this.s, id).auth_generation === generation, stale);
      if (sameBinding(b, binding)) return;
      const now = this.clock();
      this.revokeBot(id, now, true);
      this.s.run(
        "UPDATE bots SET connection_stamp=?, account_stamp=?,updated_at=? WHERE bot_id=?",
        binding.connection_stamp,
        binding.account_stamp,
        now,
        id,
      );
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
    if (current) need(!isRemoved(this.s, current.bot_id), stale);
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
        need(!isRemoved(this.s, id), stale);
        const b = botFor(s, id);
        need(generation === b.auth_generation, stale);
        const revoke =
          b.slug !== slug ||
          b.autonomy_tier !== tier ||
          (JSON.parse(b.budget_json).fanout ?? 4) !== limit ||
          !sameBinding(b, binding);
        if (revoke) this.revokeBot(id, now, false);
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
    need(
      b.status === "active" &&
        !isRemoved(this.s, b.bot_id) &&
        ["codex", "antigravity"].includes(b.provider_id),
      invalid,
    );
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
  private stopWithIndependent(
    id: string,
    now: number,
    seen: Set<string>,
    stopSelf: boolean,
  ): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    let matched = false;
    const j = jobFor(this.s, id);
    if (JSON.parse(j.scope_json).project) {
      this.coordinator.stop(j.root_job_id, "cancelled");
      return true;
    }
    if (stopSelf && ["queued", "running", "blocked", "needs_approval"].includes(j.status)) {
      this.stop(id, now);
      matched = true;
    }
    const subs = this.s.all<{ id: string; parent_id: string }>(
      "SELECT DISTINCT id,parent_id FROM form_submissions WHERE origin=? OR parent_id=?",
      id,
      id,
    );
    for (const sub of subs) {
      matched = true;
      this.s.run(
        "UPDATE form_deliveries SET state='revoked' WHERE state='pending' AND submission_id=?",
        sub.id,
      );
      if (sub.parent_id !== id) this.stopWithIndependent(sub.parent_id, now, seen, false);
    }
    this.s.run("UPDATE form_outbox SET state='blocked' WHERE job_id=? AND state='ready'", id);
    for (const child of this.s.all<Job>(
      "SELECT job_id,status FROM job_runs WHERE parent_job_id=? AND depth=(SELECT depth+1 FROM job_runs WHERE job_id=?)",
      id,
      id,
    )) {
      matched = true;
      this.stopWithIndependent(child.job_id, now, seen, true);
    }
    return matched;
  }
  cancel(id: string, includeIndependent = false, expected?: string) {
    need(typeof includeIndependent === "boolean", invalid);
    this.s.tx(() => {
      if (expected !== undefined) need(cancellation(this.s, id).digest === expected, stale);
      const job = jobFor(this.s, id);
      if (JSON.parse(job.scope_json).project) {
        this.coordinator.stop(job.root_job_id, "cancelled");
        return;
      }
      const now = this.clock();
      if (includeIndependent) {
        const targetId = isTrialJob(job) ? job.root_job_id : id;
        const stopSelf = !(job.status === "completed" && !isTrialJob(job));
        const matched = this.stopWithIndependent(targetId, now, new Set(), stopSelf);
        if (!stopSelf) {
          need(matched, stale);
          this.s.event("job", id, "descendants_stopped", now);
        }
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
        this.stopDescendants(id, now);
        this.s.event("job", id, "descendants_stopped", now);
        return;
      }
      this.stop(isTrialJob(job) ? job.root_job_id : id, now);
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
    this.reconcileOrigins();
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
        !isRemoved(this.s, id) &&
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
    if (this.reconciliation) clearImmediate(this.reconciliation);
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
