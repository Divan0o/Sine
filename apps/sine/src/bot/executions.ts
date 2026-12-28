import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import {
  actionsFor,
  isTrialJob,
  authorized,
  jobFor,
  transition,
  type Action,
  type Job,
  type Provider,
  type Receipt,
  type Worker,
} from "./domain.ts";
import { sameExperience, withExperience } from "./experience.ts";
import {
  attachJobImages,
  attachmentDigestList,
  scopeAttachments,
  verifiedImages,
  verifyAttachments,
} from "./attachments.ts";
import { claimAction, settle } from "./ledger.ts";
import { hash, invalid, need, stale, text } from "./guards.ts";
import type { BotStore } from "./store.ts";

// Only a local worker that has not attempted an input write may attest this.
export const beforeDelivery = new Error("未提交任务。");
function receiptData(receipt: Receipt | undefined, effort?: string) {
  if (
    !receipt ||
    (receipt.outcome !== "success" && receipt.outcome !== "failed") ||
    !/^[a-zA-Z0-9_-]{1,100}$/u.test(receipt.id)
  )
    return;
  let reply: string | undefined;
  let artifact = "missing";
  if (receipt.reply) {
    try {
      reply = text(receipt.reply, 32768, true);
      artifact = "valid";
    } catch {
      artifact = typeof receipt.reply === "string" && receipt.reply.length > 32768 ? "oversized" : "filtered";
      reply = "回复包含敏感内容或无效字符，未保存正文。";
    }
  }
  return JSON.stringify({
    id: receipt.id,
    outcome: receipt.outcome,
    reply,
    artifact,
    thinking_level: effort,
  });
}

export class Executions {
  readonly workers = new Map<string, Worker>();
  readonly s: BotStore;
  readonly provider: Provider;
  readonly clock: () => number;
  readonly active = new Map<string, Promise<void>>();
  closing = false;
  constructor(s: BotStore, provider: Provider, clock: () => number) {
    this.s = s;
    this.provider = provider;
    this.clock = clock;
  }
  release(id: string) {
    const worker = this.workers.get(id);
    this.workers.delete(id);
    worker?.release();
  }
  prepare(j: Job) {
    need(!isTrialJob(j), invalid);
    let worker = this.workers.get(j.job_id);
    if (!worker) {
      const prepared = withExperience(j);
      let images: ReturnType<typeof verifiedImages>;
      try {
        images = verifiedImages(this.s, j);
      } catch {
        throw beforeDelivery;
      }
      if (images.length) attachJobImages(prepared, images);
      worker = this.provider.prepare(prepared);
      this.workers.set(j.job_id, worker);
    }
    return worker;
  }
  // Only release a still-pending worker after COMMIT, never on a failed save.
  suspend(id: string) {
    const s = this.s;
    if (!this.workers.has(id)) return false;
    const saved = s.tx(() => {
      const j = jobFor(s, id);
      if (
        j.status !== "needs_approval" ||
        this.clock() - j.updated_at <= 60_000 ||
        !authorized(s, j, this.provider) ||
        !validCheckpoint(s, j)
      )
        return false;
      saveCheckpoint(s, j);
      return true;
    });
    if (saved) this.release(id);
    return saved;
  }
  claim(id: string) {
    const s = this.s;
    return s.tx(() => {
      const j = jobFor(s, id);
      if (j.status !== "running") return;
      const a = actionsFor(s, id).find((row) => row.status !== "confirmed_success");
      if (!a || a.status !== "pending_exec") return;
      const now = this.clock();
      const attachments = scopeAttachments(j);
      if (
        !authorized(s, j, this.provider) ||
        !validCheckpoint(s, j) ||
        !verifyAttachments(s, j) ||
        (attachments.length > 0 &&
          (JSON.parse(a.payload_json).scope !== hash(j.scope_json) ||
            JSON.stringify(JSON.parse(a.payload_json).attachments) !==
              JSON.stringify(attachmentDigestList(attachments)))) ||
        !sameExperience(s, j.bot_id, JSON.parse(j.scope_json).experience) ||
        hash(a.payload_json) !== a.payload_sha256 ||
        j.auth_generation !== a.auth_generation ||
        j.bot_id !== a.bot_id
      ) {
        transition(s, j, "blocked", now, "checkpoint");
        return;
      }
      return claimAction(s, j, this.provider, a, "provider.send", now);
    });
  }
  record(a: Action, receipt?: Receipt) {
    const s = this.s;
    return s.tx(() => {
      need(a.status === "executing" || a.status === "outcome_unknown", stale);
      const now = this.clock();
      const j = jobFor(s, a.job_id);
      const data = receiptData(receipt, j.thinking_level);
      if (!settle(s, j, a, now, data ?? null, receipt?.outcome === "success")) return false;
      if (j.status === "running" || j.status === "blocked" || j.status === "needs_verification") {
        if (!data && j.status !== "needs_verification")
          transition(s, j, "needs_verification", now, "unknown");
        if (data && j.status === "needs_verification") transition(s, j, "running", now);
      }
      return true;
    });
  }
  verify(id: string, actionId: string, attempt: number, choice: string) {
    const s = this.s;
    s.tx(() => {
      const j = jobFor(s, id);
      const a = actionsFor(s, id).find((x) => x.action_id === actionId);
      need(
        j.status === "needs_verification" &&
          a?.status === "outcome_unknown" &&
          a.attempt_count === attempt,
        stale,
      );
      const now = this.clock();
      const resume = choice === "resend";
      // Physical verification is mandatory for both completion and replay.
      if (a.action_kind === "worktree.apply") need(choice === "abort", stale);
      // A merge is provable locally. A manual assertion is never sufficient.
      need(
        a.action_kind !== "worktree.merge" || choice !== "completed",
        stale,
      );
      if (JSON.parse(j.scope_json).workerPatch && a.action_kind === "sandbox.run")
        need(choice !== "completed", stale);
      need(!isTrialJob(j) || choice === "abort", stale);
      need(resume || choice === "completed" || choice === "abort", invalid);
      const valid = validCheckpoint(s, j);
      if (resume) need(valid && authorized(s, j, this.provider), stale);
      const status = resume
        ? "pending_exec"
        : choice === "completed"
          ? "confirmed_success"
          : "cancelled";
      const receipt = resume
        ? null
        : JSON.stringify({
            outcome: choice === "completed" ? "success" : "aborted",
            id: "manual",
            via: "desktop",
            at: now,
          });
      need(
        s.run(
          "UPDATE action_executions SET status=?,updated_at=?,receipt_json=? WHERE action_id=? AND status='outcome_unknown' AND attempt_count=?",
          status,
          now,
          receipt,
          actionId,
          attempt,
        ) === 1,
        stale,
      );
      s.event("action", actionId, "manual_" + choice, now);
      transition(s, j, choice === "abort" ? "failed" : "running", now);
      if (valid) saveCheckpoint(s, j);
    });
  }
  async recoverAction(a: Action) {
    need(a.action_kind === "provider.send", invalid);
    if (a.status === "executing") this.record(a);
    const j = jobFor(this.s, a.job_id);
    if (
      this.provider.lookup &&
      validCheckpoint(this.s, j) &&
      authorized(this.s, j, this.provider)
    ) {
      const receipt = await this.provider.lookup(a).catch(() => undefined);
      if (!this.closing && receiptData(receipt))
        this.record({ ...a, status: "outcome_unknown" }, receipt);
    }
  }
  async execute(id: string) {
    const j = jobFor(this.s, id);
    const a = this.claim(id);
    if (!a) {
      this.release(id);
      return;
    }
    let receipt: Receipt | undefined;
    try {
      receipt = await this.prepare(j).send(a);
    } catch (error) {
      if (error === beforeDelivery) {
        this.s.tx(() => {
          if (
            this.s.run(
              "UPDATE action_executions SET status='cancelled',updated_at=? WHERE action_id=? AND status='executing' AND attempt_count=?",
              this.clock(),
              a.action_id,
              a.attempt_count,
            )
          ) {
            this.s.event("action", a.action_id, "not_sent", this.clock());
            const current = jobFor(this.s, id);
            if (current.status === "running")
              transition(this.s, current, "failed", this.clock(), "not_sent");
          }
        });
        return;
      }
      // Any other exception cannot prove non-delivery.
    } finally {
      this.release(id);
    }
    if (!this.closing) this.record(a, receipt);
  }
}
