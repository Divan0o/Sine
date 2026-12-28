import type { Job } from "./domain.ts";
import type { BotStore } from "./store.ts";

export function isTrialJob(j: Job) {
  return Object.hasOwn(JSON.parse(j.scope_json), "harness");
}

export function isTrialRef(s: BotStore, id: string): boolean {
  // Use the indexed attempt relation; never materialise an entire card's
  // transcripts or scan every historical trial on an approval/lease check.
  return !!s.get(
    `SELECT 1 FROM job_runs j WHERE j.job_id=? AND json_type(j.scope_json,'$.harness') IS NOT NULL
    UNION ALL SELECT 1 FROM card_attempts a JOIN job_runs j USING(job_id)
    WHERE a.card_id=? AND json_type(j.scope_json,'$.harness') IS NOT NULL LIMIT 1`,
    id,
    id,
  );
}

function checkLiveDelivery(s: BotStore, j: Job, seen: Set<string>): boolean {
  if (seen.has(j.job_id)) return false;
  seen.add(j.job_id);
  const scope = JSON.parse(j.scope_json) as Record<string, unknown>;
  if (scope.verificationOf) {
    if (
      !scope.workerPatch ||
      !scope.delivery ||
      typeof scope.verificationOf !== "string" ||
      !s.get(
        `SELECT 1 FROM job_runs proof JOIN action_executions a ON proof.job_id=a.job_id
        WHERE proof.job_id=? AND proof.parent_job_id=? AND proof.status='needs_approval'
        AND a.action_kind='sandbox.run' AND a.status='confirmed_success'
        AND json_extract(a.receipt_json,'$.tree')=? AND json_extract(a.receipt_json,'$.exitCode')=0`,
        scope.verificationOf,
        j.parent_job_id,
        (scope.workerPatch as { tree: string }).tree,
      )
    )
      return false;
  } else if (scope.workerPatch && scope.project === "I") {
    return (
      !!j.parent_job_id &&
      !!s.get(
        "SELECT 1 FROM project_steps WHERE job=? AND root=? AND role='I'",
        j.job_id,
        j.parent_job_id,
      )
    );
  } else if (scope.workerPatch) {
    if (
      !j.parent_job_id ||
      j.parent_job_id !== (scope.workerPatch as { sourceJobId?: unknown }).sourceJobId
    )
      return false;
    const src = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", j.parent_job_id);
    return (
      !!src &&
      !isTrialJob(src) &&
      src.status === "completed" &&
      src.bot_id === j.bot_id &&
      src.depth + 1 === j.depth &&
      src.root_job_id === j.root_job_id &&
      checkLiveDelivery(s, src, seen)
    );
  }
  if (Object.hasOwn(scope, "delivery")) {
    if (typeof scope.delivery !== "string" || !scope.delivery || !j.parent_job_id) return false;
    const parent = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", j.parent_job_id);
    if (
      !parent ||
      isTrialJob(parent) ||
      parent.status !== "completed" ||
      parent.depth + 1 !== j.depth ||
      parent.root_job_id !== j.root_job_id
    )
      return false;
    const row = s.get<{ source_id: string; target_id: string }>(
      `SELECT r.source_id, r.target_id FROM form_deliveries d
 JOIN form_submissions x ON x.id=d.submission_id
 JOIN card_edges r ON r.edge_id=d.edge_id AND r.revision=d.edge_rev
 JOIN task_cards c ON c.card_id=d.target_id AND c.revision=d.card_rev
 JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 JOIN bots b ON b.bot_id=c.bot_id
 JOIN task_cards src ON src.card_id=r.source_id
 JOIN bots sender ON sender.bot_id=src.bot_id
 WHERE d.id=? AND a.job_id=? AND x.parent_id=? AND d.state='accepted' AND r.enabled=1
 AND b.bot_id=? AND b.auth_generation=r.target_gen AND b.status='active'
 AND sender.bot_id=? AND sender.auth_generation=r.source_gen AND sender.status='active'`,
      scope.delivery,
      j.job_id,
      parent.job_id,
      j.bot_id,
      parent.bot_id,
    );
    if (
      !row ||
      row.target_id !== scope.card ||
      isTrialRef(s, row.source_id) ||
      isTrialRef(s, row.target_id)
    )
      return false;
    return checkLiveDelivery(s, parent, seen);
  }
  if (j.parent_job_id) {
    const parent = s.get<Job>("SELECT * FROM job_runs WHERE job_id=?", j.parent_job_id);
    if (!parent || parent.depth + 1 !== j.depth || parent.root_job_id !== j.root_job_id)
      return false;
    return checkLiveDelivery(s, parent, seen);
  }
  return true;
}
export function liveDelivery(s: BotStore, j: Job): boolean {
  return checkLiveDelivery(s, j, new Set<string>());
}
