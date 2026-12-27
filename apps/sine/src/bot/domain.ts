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
export const botFor = (s: BotStore, id: string) => {
  const b = s.get<Bot>("SELECT * FROM bots WHERE bot_id=?", id);
  need(b, invalid);
  return b;
};
export const editableBot = (s: BotStore, id: string) => {
  const b = botFor(s, id);
  need(["codex", "antigravity"].includes(b.provider_id), invalid);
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
function authorizedRef(
  s: BotStore,
  ref: unknown,
  provider: Provider,
  visited: Set<string>,
  verified: Set<string>,
): boolean {
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) return false;
  const r = ref as TaskRef;
  if (typeof r.job_id !== "string") return false;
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
    !liveDelivery(s, src)
  )
    return false;
  return authorizedJob(s, src, provider, visited, verified);
}
function authorizedJob(
  s: BotStore,
  j: Job,
  provider: Provider,
  visited: Set<string>,
  verified: Set<string>,
): boolean {
  if (verified.has(j.job_id)) return true;
  if (visited.has(j.job_id)) return false;
  visited.add(j.job_id);
  try {
    if (j.parent_job_id) {
      const parent = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", j.parent_job_id);
      if (
        !parent ||
        parent.depth + 1 !== j.depth ||
        parent.root_job_id !== j.root_job_id ||
        ["cancelled", "expired", "failed", "blocked"].includes(parent.status) ||
        !authorizedJob(s, parent, provider, visited, verified)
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
    if (!pinnedOwner(s, j) || !sameBinding(j, provider.binding(j.provider_id, j.model_id)))
      return false;
    const scope: unknown = JSON.parse(j.scope_json);
    if (typeof scope !== "object" || scope === null || Array.isArray(scope)) return false;
    if (Object.hasOwn(scope, "taskRefs")) {
      const refs = (scope as Record<string, unknown>).taskRefs;
      if (!Array.isArray(refs) || refs.length === 0 || refs.length > 4) return false;
      for (const ref of refs) {
        if (!authorizedRef(s, ref, provider, visited, verified)) return false;
      }
    }
    verified.add(j.job_id);
    return true;
  } catch {
    return false;
  } finally {
    visited.delete(j.job_id);
  }
}
export function authorized(s: BotStore, j: Job, provider: Provider) {
  return authorizedJob(s, j, provider, new Set(), new Set());
}
