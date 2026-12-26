import { trialLimits, isProbe } from "../../../../packages/contracts/src/sineHarness.ts";
import type { HarnessProgress } from "@t3tools/contracts";
import { evidenceProtocol } from "./evidencePolicy.ts";
import { checkedHistory } from "./checkpoint.ts";
import { actionsFor, jobFor, sameBinding, type Action, type Job } from "./domain.ts";
import { hash, need, protocolUUID, stale, text } from "./guards.ts";
import { harnessText } from "./harnessInput.ts";
import { replay, type ModelPlan, type Turn } from "./modelProtocol.ts";
import type { BotStore } from "./store.ts";

export function modelConsent(root: Job, plan: ModelPlan) {
  const count = plan.k * trialLimits.callsPerRound;
  const calls = plan.writable && !plan.overCapacity ? count + "–" + (count + 1) : String(count);
  // Keep the original v3 preview byte-for-byte for historical proofs.
  const field = (value: string) =>
    plan.protocol === evidenceProtocol ? "「" + value + "」" : value;
  const preview = text(
    [
      "L3 · " + root.model_id + " · " + plan.k + " 轮 · 预计 " + calls + " 次模型调用",
      root.provider_id === "gemini"
        ? "沿用原账号和模型，通过 Gemini CLI 单次请求发送，中断后不自动重发。"
        : root.provider_id === "antigravity"
          ? "沿用原账号和模型，通过 Antigravity 单次请求发送，中断后不自动重发。"
          : "沿用原账号和模型，通过 Codex · OpenAI 单次请求发送，中断后不自动重发。",
      "每轮提出策略、生成三份回答并对照。仅在有实测改进且允许提案时再反思一次。",
      root.provider_id === "gemini" || root.provider_id === "antigravity"
        ? "仅向上列模型发送下方输入与本次中间结果。禁用工具和搜索，仅允许模型通信。"
        : "仅向上列模型发送下方输入与本次中间结果。仅用临时只读沙箱（--sandbox read-only），禁用外网、搜索和全部工具。",
      "本次不写入改进。" + plan.target + " 的变更须另行审批。",
      "任务目标\n" + field(plan.goal),
      plan.history && "历史输出\n" + field(plan.history),
      plan.material && "补充材料\n" + field(plan.material),
      plan.checks.length && "核查项\n" + plan.checks.map(field).join("\n"),
      plan.prior && "已审批经验\n" + plan.prior.entries.map(field).join("\n"),
    ]
      .filter(Boolean)
      .join("\n\n"),
    trialLimits.consent,
    true,
  );
  return plan.protocol === evidenceProtocol ? harnessText(preview, trialLimits.consent) : preview;
}

// The original consent covers one immutable plan. Publication adds proof
// and offer fields later and can never authorize another provider turn.
function authorization(s: BotStore, root: Job, ticketId: string) {
  const { offer: _offer, proof: _proof, ...scope } = JSON.parse(root.scope_json);
  const plan: ModelPlan = scope.modelPlan;
  need(
    scope.role === "coordinator" &&
      scope.effective === "L0_READONLY" &&
      root.depth === 0 &&
      root.job_id === root.root_job_id &&
      root.workspace_mode === "task_folder" &&
      plan &&
      plan.target === scope.target &&
      (plan.k === 1 || plan.k === 2) &&
      plan.workers.length === plan.k,
    stale,
  );
  const preview = modelConsent(root, plan);
  const payload = JSON.stringify({
    kind: "harness.authorize",
    scope: hash(JSON.stringify(scope)),
    preview: hash(preview),
    session: root.thread_id,
    model: root.model_id,
    ...(root.thinking_level ? { thinking_level: root.thinking_level } : {}),
    objective: root.objective_digest,
  });
  const last = plan.workers.at(-1)!;
  const t = s.get<{ status: string }>(
    "SELECT t.status FROM harness_trials t JOIN approval_tickets p ON t.authorization_ticket_id=p.ticket_id " +
      "WHERE t.engine='model' AND t.trial_id=? AND t.root_job_id=? AND t.bot_id=? AND t.mode=? AND t.budget_k=? " +
      "AND t.ref_job_id=? AND t.candidate_ids_json=? AND p.ticket_id=? AND p.bot_id=t.bot_id AND p.job_id=t.root_job_id " +
      "AND p.action_kind='harness.authorize' AND p.risk_level='L3' AND p.auth_generation=? AND p.status='approved' " +
      "AND p.decided_via='desktop' AND p.decided_option_id='approve' AND p.decided_at<p.expires_at " +
      "AND p.payload_json=? AND p.payload_sha256=? AND p.preview_json=?",
    scope.harness,
    root.job_id,
    root.bot_id,
    plan.mode,
    plan.k,
    last.reference,
    JSON.stringify([last.general, last.domain]),
    ticketId,
    root.auth_generation,
    payload,
    hash(payload),
    JSON.stringify({ diff: preview }),
  );
  need(t, stale);
  return { plan, status: t.status, payload };
}

export function validAuthorization(s: BotStore, j: Job, id: string) {
  try {
    const { plan, status } = authorization(s, j, id);
    return plan.protocol === evidenceProtocol && status === "queued";
  } catch {
    return false;
  }
}

export type ModelTurn = Turn & { payload: string; action: Action | undefined };

type Progress = typeof HarnessProgress.Type;
type Submission = { id: string; reply: string };

export function modelState(s: BotStore, root: Job, submission?: Submission) {
  return inspectChain(s, root, submission);
}

// A terminal audit can never supply a prompt to the scheduler or a proof
// to the writer. An invalid link quarantines the entire partial projection.
export function modelProgress(s: BotStore, root: Job): Progress[] {
  const progress: Progress[] = [];
  try {
    inspectChain(s, root, undefined, progress);
    return progress;
  } catch {
    return [];
  }
}

function stoppedStatus(a: Action, child: Job, input: string): Progress["status"] {
  need(a.attempt_count === 1, stale);
  if (a.status === "outcome_unknown") {
    need(child.status === "needs_verification" && a.receipt_json === null, stale);
    return "outcome_unknown";
  }
  need(a.receipt_json && child.status === "failed", stale);
  const r = JSON.parse(a.receipt_json);
  if (a.status === "cancelled") {
    need(r?.outcome === "aborted" && r.id === "manual" && r.via === "desktop", stale);
    return "cancelled";
  }
  need(a.status === "confirmed_failed" && r?.input === input, stale);
  if (r.outcome === "not_sent") {
    need(r.id === a.action_id && r.via === "desktop", stale);
    return "not_sent";
  }
  need(r.outcome === "failed" && typeof r.id === "string" && /^[a-f0-9]{64}$/u.test(r.id), stale);
  return "confirmed_failed";
}

// Rebuild the exact approved prompts and check the complete chain. No prompt
// or response is trusted simply because a child has reached "completed".
function inspectChain(s: BotStore, root: Job, submission?: Submission, progress?: Progress[]) {
  const grant = actionsFor(s, root.job_id)[0];
  need(
    grant?.ticket_id &&
      grant.action_kind === "harness.authorize" &&
      grant.status === "confirmed_success" &&
      grant.receipt_json === JSON.stringify({ via: "desktop", id: grant.action_id }) &&
      grant.attempt_count === 1 &&
      grant.bot_id === root.bot_id &&
      grant.auth_generation === root.auth_generation,
    stale,
  );
  const { plan, status, payload } = authorization(s, root, grant.ticket_id);
  need(
    (progress
      ? status === "failed" || status === "cancelled"
      : status === "running" || status === "completed") &&
      grant.payload_json === payload &&
      grant.payload_sha256 === hash(payload),
    stale,
  );
  const trialId = JSON.parse(root.scope_json).harness;
  const jobs = new Map<string, Job>();
  const actions = new Map<string, Action>();
  for (const [i, group] of plan.workers.entries()) {
    for (const [role, id] of Object.entries(group)) {
      const child = jobFor(s, id);
      need(
        protocolUUID(id) &&
          !jobs.has(id) &&
          child.parent_job_id === root.job_id &&
          child.root_job_id === root.job_id &&
          child.depth === 1 &&
          child.bot_id === root.bot_id &&
          child.auth_generation === root.auth_generation &&
          sameBinding(child, root) &&
          child.workspace_mode === "task_folder" &&
          child.scope_json ===
            JSON.stringify({ harness: trialId, role, effective: "L0_READONLY", round: i + 1 }) &&
          (child.status === "completed" ||
            (progress &&
              ["failed", "cancelled", "blocked", "needs_verification"].includes(child.status)) ||
            (status === "running" && (child.status === "queued" || child.status === "running"))),
        stale,
      );
      jobs.set(id, child);
      for (const a of checkedHistory(s, child)) {
        const key = id + ":" + JSON.parse(a.payload_json).phase;
        need(
          !actions.has(key) &&
            a.ticket_id === null &&
            a.action_kind === "harness.model" &&
            a.auth_generation === root.auth_generation &&
            a.bot_id === root.bot_id,
          stale,
        );
        actions.set(key, a);
      }
    }
  }
  need(jobs.size === plan.k * trialLimits.workersPerRound, stale);
  const next: ModelTurn[] = [];
  const chain = [hash(JSON.stringify([grant.action_id, grant.payload_sha256, grant.receipt_json]))];
  const result = replay(plan, (turn) => {
    const { jobId, phase, round, prompt } = turn;
    const child = jobs.get(jobId);
    need(child && child.thinking_level === root.thinking_level, stale);
    const key = jobId + ":" + phase;
    const action = actions.get(key);
    actions.delete(key);
    const input = hash(prompt);
    const payload = JSON.stringify({
      grant: grant.action_id,
      ...(child.thinking_level ? { thinking_level: child.thinking_level } : {}),
      phase,
      round,
      input,
      scope: hash(child.scope_json),
      experience: plan.prior?.fileSha256,
    });
    if (action)
      need(action.payload_json === payload && action.payload_sha256 === hash(payload), stale);
    if (action && action.action_id === submission?.id) {
      need(action.status === "executing" && child.status === "running", stale);
      return submission.reply;
    }
    need(round === 1 || round === 2, stale);
    if (!action || action.status !== "confirmed_success") {
      need(child.status !== "completed", stale);
      if (progress) {
        if (action) progress.push({ phase, round, status: stoppedStatus(action, child, input) });
        return;
      }
      need(status === "running", stale);
      next.push({ ...turn, payload, action });
      return;
    }
    need(action.attempt_count === 1 && action.receipt_json, stale);
    const r = JSON.parse(action.receipt_json);
    need(
      r &&
        r.outcome === "success" &&
        r.input === input &&
        typeof r.reply === "string" &&
        r.output === hash(r.reply) &&
        typeof r.id === "string" &&
        /^[a-f0-9]{64}$/u.test(r.id),
      stale,
    );
    const probe = isProbe(phase);
    if (probe) need(child.status === "completed" && child.summary_md === r.reply, stale);
    progress?.push({
      phase,
      round,
      status: "confirmed_success",
      ...(probe ? { output: harnessText(r.reply) } : {}),
    });
    chain.push(
      hash(
        JSON.stringify([
          action.action_id,
          jobId,
          action.external_idem_key,
          action.payload_sha256,
          action.receipt_json,
        ]),
      ),
    );
    return r.reply;
  });
  need(!actions.size && (progress || result || next.length), stale);
  return { plan, result, next, chain, jobs };
}
