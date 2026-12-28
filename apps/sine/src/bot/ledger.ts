import { projectAction } from "./projectReview.ts";
import { liveDelivery } from "./forms.ts";
import { modelState, validAuthorization, type ModelTurn } from "./modelProof.ts";
import { validTrialProof } from "./trialProof.ts";
import { NodeCrypto } from "./platform.ts";
import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import {
  jobFor,
  authorized,
  tier,
  isTrialJob,
  type Action,
  type Job,
  type Provider,
} from "./domain.ts";
import { hash, invalid, need, stale } from "./guards.ts";
import type { BotStore } from "./store.ts";

type Kind =
  | "provider.send"
  | "harness.probe"
  | "harness.authorize"
  | "harness.model"
  | "experience.append"
  | "skill.draft"
  | "routine.prompt"
  | "handoff_escalation"
  | "memory.append"
  | "sandbox.run"
  | "worktree.apply"
  | "worktree.merge";
const autoPayload = (j: Job) => JSON.stringify({ scope: hash(j.scope_json) });

// A read-only probe can never be exchanged for a worktree or provider
// action. An orphaned action whose ticket FK was cleared is not automatic.
function automatic(s: BotStore, j: Job, kind: Kind) {
  if (kind === "sandbox.run")
    return (
      !isTrialJob(j) &&
      j.workspace_mode === "git_worktree" &&
      !JSON.parse(j.scope_json).workerPatch &&
      tier(s, j) === "L1B_SANDBOX_EXEC"
    );
  if (kind !== "harness.probe" || !isTrialJob(j)) return false;
  const scope = JSON.parse(j.scope_json);
  return (
    j.depth === 1 &&
    j.parent_job_id === j.root_job_id &&
    j.workspace_mode === "task_folder" &&
    scope.effective === "L0_READONLY" &&
    s.get(
      `SELECT 1 FROM harness_trials WHERE trial_id=? AND root_job_id=? AND bot_id=? AND engine='deterministic' AND status='running'
     AND CASE ? WHEN 'reference' THEN ref_job_id WHEN 'general' THEN json_extract(candidate_ids_json,'$[0]')
     WHEN 'domain' THEN json_extract(candidate_ids_json,'$[1]') END=?`,
      scope.harness,
      j.root_job_id,
      j.bot_id,
      scope.role,
      j.job_id,
    )
  );
}
export function stageSandbox(s: BotStore, j: Job, now: number) {
  return stage(s, j, now, "sandbox.run");
}
export function stageProbe(s: BotStore, j: Job, now: number) {
  return stage(s, j, now, "harness.probe");
}
// The child row cannot own the coordinator's unique ticket. Its grant,
// phase, input digest and parent checkpoint must all match the replay.
export function claimModel(s: BotStore, j: Job, provider: Provider, turn: ModelTurn, now: number) {
  need(!turn.action && turn.jobId === j.job_id && j.status === "running", stale);
  const staged = stage(s, j, now, "harness.model", turn.payload);
  return claimAction(s, jobFor(s, j.job_id), provider, staged, "harness.model", now);
}
function stage(
  s: BotStore,
  j: Job,
  now: number,
  kind: "sandbox.run" | "harness.probe" | "harness.model",
  payload = autoPayload(j),
) {
  need(
    s.db.isTransaction &&
      (kind === "harness.model" || automatic(s, j, kind)) &&
      validCheckpoint(s, j),
    invalid,
  );
  const key = NodeCrypto.randomUUID();
  const action = s.get<Action>(
    `INSERT INTO action_executions(action_id,job_id,bot_id,action_kind,target_summary,payload_json,payload_sha256,external_idem_key,auth_generation,status,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,'pending_exec',?,?) RETURNING *`,
    key,
    j.job_id,
    j.bot_id,
    kind,
    j.input_prompt,
    payload,
    hash(payload),
    NodeCrypto.randomUUID(),
    j.auth_generation,
    now,
    now,
  );
  need(action, invalid);
  s.event("action", key, "pending_exec", now);
  saveCheckpoint(s, j);
  return action;
}

export function assertAction(s: BotStore, j: Job, provider: Provider, a: Action, kind: Kind) {
  need(
    s.db.isTransaction &&
      j.status === "running" &&
      liveDelivery(s, j) &&
      authorized(s, j, provider) &&
      validCheckpoint(s, j) &&
      a.action_kind === kind &&
      j.bot_id === a.bot_id &&
      j.job_id === a.job_id &&
      j.auth_generation === a.auth_generation &&
      a.payload_sha256 === hash(a.payload_json),
    stale,
  );
  if (kind === "harness.model") {
    const root = jobFor(s, j.root_job_id);
    need(
      a.ticket_id === null &&
        isTrialJob(j) &&
        root.status === "running" &&
        validCheckpoint(s, root) &&
        modelState(s, root).next.some(
          (t) => t.action?.action_id === a.action_id && t.payload === a.payload_json,
        ),
      stale,
    );
    return;
  }
  if (a.ticket_id === null) {
    need(automatic(s, j, kind) && a.payload_json === autoPayload(j), stale);
    return;
  }
  need(
    s.get(
      `SELECT 1 FROM approval_tickets WHERE ticket_id=? AND job_id=? AND bot_id=? AND auth_generation=?
     AND action_kind=? AND status='approved' AND payload_sha256=? AND payload_json=?
     AND (action_kind NOT IN ('memory.append','experience.append','routine.prompt') OR base_file_sha256=json_extract(payload_json,'$.base'))`,
      a.ticket_id,
      j.job_id,
      j.bot_id,
      j.auth_generation,
      kind,
      a.payload_sha256,
      a.payload_json,
    ),
    stale,
  );
  if (kind === "provider.send" || kind === "harness.authorize")
    need(j.thinking_level && JSON.parse(a.payload_json).thinking_level === j.thinking_level, stale);
  if (kind === "harness.authorize") {
    need(validAuthorization(s, j, a.ticket_id), stale);
    return;
  }
  if (isTrialJob(j)) {
    const scope = JSON.parse(j.scope_json);
    need(
      scope.role === "coordinator" &&
        scope.offer?.kind === kind &&
        validTrialProof(s, j) &&
        ["memory.append", "experience.append", "routine.prompt", "skill.draft"].includes(kind) &&
        s.get(
          "SELECT 1 FROM harness_trials WHERE root_job_id=? AND trial_id=? AND bot_id=? AND status='completed' AND proposal_ticket_id=? AND adopted_variant!='reference'",
          j.job_id,
          scope.harness,
          j.bot_id,
          a.ticket_id,
        ),
      stale,
    );
  }
  if (isTrialJob(j) || (kind !== "provider.send" && kind !== "memory.append"))
    need(JSON.parse(a.payload_json).scope === hash(j.scope_json), stale);
  const jobScope = JSON.parse(j.scope_json);
  if (kind === "worktree.apply") need(!!jobScope.workerPatch, stale);
  if (jobScope.workerPatch) {
    need(
      !isTrialJob(j) &&
        j.workspace_mode === "git_worktree" &&
        tier(s, j) !== "L0_READONLY" &&
        a.ticket_id !== null &&
        ["worktree.apply", "sandbox.run", "worktree.merge"].includes(kind),
      stale,
    );
    if (kind === "sandbox.run" || kind === "worktree.merge") {
      need(
        s.get(
          `SELECT 1 FROM action_executions WHERE job_id=? AND bot_id=? AND action_kind='worktree.apply'
           AND ticket_id IS NOT NULL AND status='confirmed_success'`,
          j.job_id,
          j.bot_id,
        ),
        stale,
      );
    }
    if (kind === "worktree.merge") {
      need(!jobScope.verificationOf, stale);
      need(
        s.get(
          `SELECT 1 FROM action_executions WHERE job_id=? AND bot_id=? AND action_kind='sandbox.run'
           AND ticket_id IS NOT NULL AND status='confirmed_success'`,
          j.job_id,
          j.bot_id,
        ),
        stale,
      );
    }
  }
}

export function claimAction(
  s: BotStore,
  j: Job,
  provider: Provider,
  a: Action,
  kind: Kind,
  now: number,
) {
  projectAction(s, j, kind, provider);
  if (JSON.parse(j.scope_json).project)
    need(a.ticket_id && JSON.parse(a.payload_json).scope === hash(j.scope_json), stale);
  assertAction(s, j, provider, a, kind);
  need(
    a.status === "pending_exec" &&
      s.run(
        `UPDATE action_executions SET status='executing',attempt_count=attempt_count+1,updated_at=?,unknown_reason=NULL
      WHERE action_id=? AND job_id=? AND status='pending_exec' AND attempt_count=? AND action_kind=?
      AND ticket_id IS ? AND payload_sha256=? AND auth_generation=? AND external_idem_key=?`,
        now,
        a.action_id,
        j.job_id,
        a.attempt_count,
        kind,
        a.ticket_id,
        a.payload_sha256,
        j.auth_generation,
        a.external_idem_key,
      ) === 1,
    stale,
  );
  s.event("action", a.action_id, "executing", now);
  saveCheckpoint(s, j);
  return { ...a, status: "executing", attempt_count: a.attempt_count + 1 };
}

// A delayed result can only settle the exact attempt that started it.
export function settle(
  s: BotStore,
  j: Job,
  a: Action,
  now: number,
  data: string | null,
  ok: boolean,
  reason = "missing_receipt",
) {
  need(s.db.isTransaction && (a.status === "executing" || a.status === "outcome_unknown"), stale);
  const next = !data ? "outcome_unknown" : ok ? "confirmed_success" : "confirmed_failed";
  const valid = validCheckpoint(s, j);
  if (
    !s.run(
      `UPDATE action_executions SET status=?,receipt_json=?,updated_at=?,unknown_reason=?
    WHERE action_id=? AND status=? AND attempt_count=? AND job_id=? AND external_idem_key=? AND action_kind=?`,
      next,
      data,
      now,
      data ? null : reason,
      a.action_id,
      a.status,
      a.attempt_count,
      j.job_id,
      a.external_idem_key,
      a.action_kind,
    )
  )
    return false;
  s.event("action", a.action_id, next, now);
  if (valid) saveCheckpoint(s, j);
  return true;
}

export function localReceipt(s: BotStore, j: Job, a: Action, now: number, ok = true) {
  need(settle(s, j, a, now, JSON.stringify({ via: "desktop", id: a.action_id }), ok), stale);
}
