import { isTrialJob, liveDelivery } from "./deliveryAccess.ts";
export { isTrialJob } from "./deliveryAccess.ts";
import type { Level } from "./policy.ts";
import { need, invalid, hash } from "./guards.ts";
import type { BotStore } from "./store.ts";

export type Binding = {
  provider_id: string;
  model_id: string;
  connection_stamp: string;
  account_stamp: string;
};
export type Bot = Binding & {
  role: "standard" | "worker";
  bot_id: string;
  auto_trigger_enabled: number;
  evo_enabled: number;
  slug: string;
  display_name: string;
  status: string;
  vault_dir_rel: string;
  vault_identity: string | null;
  auth_generation: number;
  autonomy_tier: Level | "L2_CONTROLLED";
  thinking_level: string;
  ui_synth_json: string;
  budget_json: string;
};
export type Job = Binding & {
  job_id: string;
  bot_id: string;
  thinking_level: string;
  parent_job_id: string | null;
  root_job_id: string;
  depth: number;
  scope_json: string;
  workspace_mode: string;
  git_branch: string | null;
  thread_id: string;
  trigger_source: string;
  auth_generation: number;
  input_prompt: string;
  objective_digest: string;
  workspace_path: string;
  workspace_pin: string | null;
  workspace_release: string | null;
  status: Status;
  checkpoint_json: string | null;
  updated_at: number;
  created_at: number;
  summary_md: string | null;
  error_code: string | null;
};
export type Action = {
  action_id: string;
  action_kind: string;
  ticket_id: string | null;
  job_id: string;
  bot_id: string;
  payload_sha256: string;
  payload_json: string;
  external_idem_key: string;
  status: string;
  auth_generation: number;
  receipt_json: string | null;
  attempt_count: number;
};
export type Receipt = { outcome: "success" | "failed"; id: string; reply?: string };
export type Worker = {
  release: () => void;
  send: (action: Action) => Promise<Receipt | undefined>;
};
export type Provider = {
  binding: (provider: string, model: string) => Binding | undefined;
  efforts?: (provider: string, model: string) => readonly string[];
  prepare: (job: Job) => Worker;
  lookup?: (action: Action) => Promise<Receipt | undefined>;
};
const transitions = {
  queued: ["running", "blocked", "failed", "cancelled"],
  running: ["needs_approval", "needs_verification", "blocked", "completed", "failed", "cancelled"],
  needs_approval: ["running", "blocked", "failed", "expired", "cancelled"],
  needs_verification: ["running", "failed", "completed"],
  blocked: ["running", "failed", "cancelled", "needs_verification"],
  completed: [],
  cancelled: [],
  failed: [],
  expired: [],
} as const;
export type Status = keyof typeof transitions;
export const terminalStatus = (status: string) =>
  Object.hasOwn(transitions, status) && transitions[status as Status].length === 0;
export const botFor = (s: BotStore, id: string) => {
  const b = s.get<Bot>("SELECT * FROM bots WHERE bot_id=?", id);
  need(b, invalid);
  return b;
};
export function isRemoved(s: BotStore, id: string) {
  return !!s.get("SELECT 1 FROM removed_bots WHERE bot_id=?", id);
}
export function supportedBot(s: BotStore, b: Pick<Bot, "bot_id" | "provider_id">) {
  return ["codex", "antigravity"].includes(b.provider_id) && !isRemoved(s, b.bot_id);
}
export const editableBot = (s: BotStore, id: string) => {
  const b = botFor(s, id);
  need(supportedBot(s, b), invalid);
  return b;
};
export const jobFor = (s: BotStore, id: string) => {
  const j = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", id);
  need(j, invalid);
  return j;
};
export const actionsFor = (s: BotStore, id: string) =>
  s.all<Action>("SELECT * FROM action_executions WHERE job_id=? ORDER BY created_at,rowid", id);
export function transition(
  s: BotStore,
  j: Job,
  next: Status,
  now: number,
  code: string | null = null,
) {
  const allowed: readonly Status[] = transitions[j.status];
  need(allowed.includes(next), invalid);
  const finished = transitions[next].length === 0;
  need(
    s.run(
      "UPDATE job_runs SET status=?,updated_at=?,started_at=CASE WHEN ?='running' THEN coalesce(started_at,?) ELSE started_at END,finished_at=?,error_code=? WHERE job_id=? AND status=?",
      next,
      now,
      next,
      now,
      finished ? now : null,
      code,
      j.job_id,
      j.status,
    ) === 1,
    invalid,
  );
  if (j.parent_job_id) {
    const edge =
      next === "running"
        ? "accepted"
        : next === "completed"
          ? "completed"
          : next === "cancelled"
            ? "cancelled"
            : finished
              ? "failed"
              : null;
    if (
      edge &&
      s.run(
        "UPDATE handoff_edges SET status=?,updated_at=? WHERE to_job_id=? AND status!=?",
        edge,
        now,
        j.job_id,
        edge,
      )
    )
      s.event("handoff", j.job_id, edge, now);
  }
  s.event("job", j.job_id, next, now);
  if (finished || next === "blocked" || next === "needs_verification")
    s.onEnd?.(j.job_id, next, now);
}
export function sameBinding(a: Binding, b: Binding | undefined) {
  return (
    !!b &&
    !!a.connection_stamp &&
    !!a.account_stamp &&
    a.connection_stamp === b.connection_stamp &&
    a.account_stamp === b.account_stamp &&
    a.model_id === b.model_id &&
    a.provider_id === b.provider_id
  );
}
// L2 is approval-only, never a source of silent execution rights.
export function delegable(value: Bot["autonomy_tier"]): Level {
  return value === "L2_CONTROLLED" ? "L1A_FILE_IO" : value;
}
export function tier(s: BotStore, j: Job): Bot["autonomy_tier"] {
  return JSON.parse(j.scope_json).effective ?? botFor(s, j.bot_id).autonomy_tier;
}
// Pausing stops admission. In-flight work may finish, and SQL still
// requires an active bot before accepting any pending decision.
export function pinnedOwner(s: BotStore, j: Job) {
  const b = botFor(s, j.bot_id);
  return (
    (b.status === "active" || b.status === "paused") &&
    b.auth_generation === j.auth_generation &&
    sameBinding(j, b)
  );
}
export type TaskRef = Binding & {
  job_id: string;
  bot_id: string;
  auth_generation: number;
  summary_sha256: string;
};
export type HistoryRef = TaskRef & {
  message_sha256: string;
};
const MAX_AUTH_NODES = 1024;
const SHA256_RE = /^[a-f0-9]{64}$/u;
type AuthContext = {
  onRevoked?: (() => void) | undefined;
  visited: Set<string>;
  verified: Set<string>;
  budget: { left: number };
};
type SubmissionRow = {
  id: string;
  origin: string;
  parent_id: string;
  body: string;
};
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasReceiptEvidence(s: BotStore, src: Job): boolean {
  return (
    typeof src.summary_md === "string" &&
    !!s.get(
      `SELECT 1 FROM action_executions a
       WHERE a.job_id=? AND a.bot_id=? AND a.auth_generation=?
         AND a.action_kind='provider.send' AND a.status='confirmed_success'
         AND coalesce(json_extract(a.receipt_json,'$.artifact'),'valid')='valid'
         AND json_extract(a.receipt_json,'$.reply')=?`,
      src.job_id,
      src.bot_id,
      src.auth_generation,
      src.summary_md,
    )
  );
}
function recentHistoryIds(s: BotStore, j: Job): string[] | null {
  const self = s.get<{ previous_id: string | null; body_only: number }>(
    "SELECT previous_id, coalesce(body_only,0) body_only FROM task_numbers WHERE job_id=?",
    j.job_id,
  );
  if (!self || self.body_only !== 0 || typeof self.previous_id !== "string" || !self.previous_id)
    return null;
  const ids: string[] = [];
  const seen = new Set<string>([j.job_id]);
  let cursor: string | null = self.previous_id;
  while (cursor && ids.length < 4) {
    if (seen.has(cursor)) return null;
    seen.add(cursor);
    const row: { job_id: string; bot_id: string; previous_id: string | null } | undefined = s.get<{
      job_id: string;
      bot_id: string;
      previous_id: string | null;
    }>(
      `SELECT j.job_id, j.bot_id, n.previous_id
       FROM job_runs j JOIN task_numbers n ON n.job_id=j.job_id
       WHERE j.job_id=?`,
      cursor,
    );
    if (!row || row.bot_id !== j.bot_id) return null;
    ids.push(row.job_id);
    cursor = row.previous_id;
  }
  return ids.length > 0 ? ids : null;
}
function validHistorySource(s: BotStore, src: Job, provider: Provider, ctx: AuthContext): boolean {
  if (
    src.status !== "completed" ||
    isTrialJob(src) ||
    !hasReceiptEvidence(s, src) ||
    !liveDelivery(s, src)
  )
    return false;
  const srcScope: unknown = JSON.parse(src.scope_json);
  if (!isPlainRecord(srcScope) || (Object.hasOwn(srcScope, "project") && srcScope.project !== null))
    return false;
  return authorizedJob(s, src, provider, ctx);
}
function authorizedHistoryRef(
  s: BotStore,
  j: Job,
  ref: unknown,
  allowedIds: ReadonlySet<string>,
  provider: Provider,
  ctx: AuthContext,
): string | null {
  if (!isPlainRecord(ref)) return null;
  const r = ref as HistoryRef;
  if (
    typeof r.job_id !== "string" ||
    !r.job_id ||
    !allowedIds.has(r.job_id) ||
    typeof r.bot_id !== "string" ||
    r.bot_id !== j.bot_id ||
    !Number.isSafeInteger(r.auth_generation) ||
    r.auth_generation < 1 ||
    typeof r.summary_sha256 !== "string" ||
    !SHA256_RE.test(r.summary_sha256) ||
    typeof r.message_sha256 !== "string" ||
    !SHA256_RE.test(r.message_sha256)
  )
    return null;
  const src = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", r.job_id);
  if (
    !src ||
    src.bot_id !== r.bot_id ||
    src.auth_generation !== r.auth_generation ||
    !sameBinding(r, src) ||
    typeof src.summary_md !== "string" ||
    hash(src.summary_md) !== r.summary_sha256
  )
    return null;
  const msgRow = s.get<{ message: string }>(
    "SELECT coalesce(n.message, j.input_prompt) message FROM job_runs j JOIN task_numbers n ON n.job_id=j.job_id WHERE j.job_id=?",
    src.job_id,
  );
  if (!msgRow || typeof msgRow.message !== "string" || hash(msgRow.message) !== r.message_sha256)
    return null;
  return validHistorySource(s, src, provider, ctx) ? src.job_id : null;
}
function authorizedFormSource(
  s: BotStore,
  j: Job,
  scope: Record<string, unknown>,
  provider: Provider,
  ctx: AuthContext,
): boolean {
  const hasFormSource = Object.hasOwn(scope, "formSource");
  const hasSubmission = Object.hasOwn(scope, "submission");
  const syntheticSubs = s.all<SubmissionRow>(
    "SELECT id, origin, parent_id, body FROM form_submissions WHERE parent_id=? AND origin!=parent_id",
    j.job_id,
  );
  if (!hasFormSource && !hasSubmission && syntheticSubs.length === 0) return true;
  if (!hasFormSource || !hasSubmission) return false;
  const formSource = scope.formSource;
  const submission = scope.submission;
  if (
    typeof formSource !== "string" ||
    !formSource ||
    typeof submission !== "string" ||
    !submission ||
    formSource === j.job_id
  )
    return false;
  if (j.parent_job_id !== null || j.depth !== 0 || j.root_job_id !== j.job_id) return false;
  if (syntheticSubs.length !== 1) return false;
  const allSubs = s.all<SubmissionRow>(
    "SELECT id, origin, parent_id, body FROM form_submissions WHERE parent_id=?",
    j.job_id,
  );
  if (allSubs.length !== 1) return false;
  const sub = allSubs[0]!;
  if (
    sub.id !== submission ||
    sub.origin !== formSource ||
    sub.parent_id !== j.job_id ||
    sub.origin === j.job_id ||
    j.input_prompt !== sub.body
  )
    return false;
  const origin = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", sub.origin);
  if (
    !origin ||
    origin.status !== "completed" ||
    origin.bot_id !== j.bot_id ||
    isTrialJob(origin) ||
    !hasReceiptEvidence(s, origin) ||
    !liveDelivery(s, origin)
  )
    return false;
  const originScope: unknown = JSON.parse(origin.scope_json);
  if (
    !isPlainRecord(originScope) ||
    (Object.hasOwn(originScope, "project") && originScope.project !== null) ||
    Object.hasOwn(originScope, "formSource") ||
    Object.hasOwn(originScope, "submission")
  )
    return false;
  return authorizedJob(s, origin, provider, ctx);
}
function authorizedRef(s: BotStore, ref: unknown, provider: Provider, ctx: AuthContext): boolean {
  if (!isPlainRecord(ref)) return false;
  const r = ref as TaskRef;
  if (typeof r.job_id !== "string" || !r.job_id) return false;
  const src = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", r.job_id);
  if (
    !src ||
    src.status !== "completed" ||
    src.bot_id !== r.bot_id ||
    src.auth_generation !== r.auth_generation ||
    !sameBinding(r, src) ||
    typeof src.summary_md !== "string" ||
    hash(src.summary_md) !== r.summary_sha256 ||
    isTrialJob(src) ||
    !hasReceiptEvidence(s, src) ||
    !liveDelivery(s, src)
  )
    return false;
  return authorizedJob(s, src, provider, ctx);
}
function authorizedJob(s: BotStore, j: Job, provider: Provider, ctx: AuthContext): boolean {
  if (ctx.verified.has(j.job_id)) return true;
  if (ctx.visited.has(j.job_id)) return false;
  if (ctx.budget.left <= 0) return false;
  ctx.budget.left--;
  ctx.visited.add(j.job_id);
  try {
    if (j.parent_job_id) {
      const parent = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", j.parent_job_id);
      if (
        !parent ||
        parent.depth + 1 !== j.depth ||
        parent.root_job_id !== j.root_job_id ||
        ["cancelled", "expired", "failed", "blocked"].includes(parent.status) ||
        !authorizedJob(s, parent, provider, ctx)
      )
        return false;
    }
    if (!["codex", "antigravity"].includes(j.provider_id)) return false;
    if (
      j.thinking_level &&
      j.thinking_level !== "default" &&
      provider.efforts &&
      !provider.efforts(j.provider_id, j.model_id).includes(j.thinking_level)
    )
      return false;
    if (!pinnedOwner(s, j)) {
      ctx.onRevoked?.();
      return false;
    }
    if (!sameBinding(j, provider.binding(j.provider_id, j.model_id))) return false;
    const scope: unknown = JSON.parse(j.scope_json);
    if (!isPlainRecord(scope)) return false;
    if (Object.hasOwn(scope, "delivery")) {
      if (typeof scope.delivery !== "string" || !scope.delivery || !j.parent_job_id) return false;
      const sub = s.get<SubmissionRow>(
        `SELECT x.id, x.origin, x.parent_id, x.body
         FROM form_deliveries d JOIN form_submissions x ON x.id=d.submission_id
         WHERE d.id=?`,
        scope.delivery,
      );
      if (!sub || sub.parent_id !== j.parent_job_id) return false;
      if (sub.origin !== sub.parent_id) {
        const parent = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", sub.parent_id);
        if (!parent) return false;
        const parentScope: unknown = JSON.parse(parent.scope_json);
        if (
          !isPlainRecord(parentScope) ||
          parentScope.formSource !== sub.origin ||
          parentScope.submission !== sub.id
        )
          return false;
      }
    }
    if (!authorizedFormSource(s, j, scope, provider, ctx)) return false;
    if (Object.hasOwn(scope, "taskRefs")) {
      const refs = scope.taskRefs;
      if (!Array.isArray(refs) || refs.length === 0 || refs.length > 4) return false;
      for (const ref of refs) {
        if (!authorizedRef(s, ref, provider, ctx)) return false;
      }
    }
    if (Object.hasOwn(scope, "historyRefs")) {
      const refs = scope.historyRefs;
      if (!Array.isArray(refs) || refs.length === 0 || refs.length > 4) return false;
      const chain = recentHistoryIds(s, j);
      if (!chain) return false;
      const allowedIds = new Set(chain);
      const seenRefs = new Set<string>();
      for (const ref of refs) {
        const id = authorizedHistoryRef(s, j, ref, allowedIds, provider, ctx);
        if (!id || seenRefs.has(id)) return false;
        seenRefs.add(id);
      }
    } else if (Object.hasOwn(scope, "conversation")) {
      const self = s.get<{ previous_id: string | null; body_only: number }>(
        "SELECT previous_id, coalesce(body_only,0) body_only FROM task_numbers WHERE job_id=?",
        j.job_id,
      );
      if (!self) return false;
      if (self.body_only !== 1) {
        if (self.body_only !== 0) return false;
        const chain = recentHistoryIds(s, j);
        if (!chain) return false;
        for (const prevId of chain) {
          const prev = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", prevId);
          if (!prev || !validHistorySource(s, prev, provider, ctx)) return false;
        }
      }
    }
    ctx.verified.add(j.job_id);
    return true;
  } catch {
    return false;
  } finally {
    ctx.visited.delete(j.job_id);
  }
}
// Workbench results are a separate disclosure. A valid provider binding alone
// cannot authorize exporting history or attachments to a different principal.
export function independentResult(s: BotStore, j: Job, provider: Provider) {
  if (j.root_job_id !== j.job_id || j.parent_job_id || j.status !== "completed") return false;
  const scope: unknown = JSON.parse(j.scope_json);
  if (!isPlainRecord(scope) || !authorized(s, j, provider) || !hasReceiptEvidence(s, j))
    return false;
  if (
    [
      "formSource",
      "submission",
      "historyRefs",
      "taskRefs",
      "delivery",
      "project",
      "harness",
      "attachments",
      "verificationOf",
      "workerPatch",
    ].some((k) => Object.hasOwn(scope, k))
  )
    return false;
  const turn = s.get<{ previous_id: string | null; body_only: number }>(
    "SELECT previous_id,body_only FROM task_numbers WHERE job_id=?",
    j.job_id,
  );
  if (!turn || s.get("SELECT 1 FROM job_attachments WHERE job_id=? LIMIT 1", j.job_id))
    return false;
  if (turn.previous_id || Object.hasOwn(scope, "conversation")) {
    return !!turn.previous_id && turn.body_only === 1 && typeof scope.conversation === "string";
  }
  return true;
}

export function authorized(s: BotStore, j: Job, provider: Provider, onRevoked?: () => void) {
  return authorizedJob(s, j, provider, {
    onRevoked,
    visited: new Set(),
    verified: new Set(),
    budget: { left: MAX_AUTH_NODES },
  });
}
