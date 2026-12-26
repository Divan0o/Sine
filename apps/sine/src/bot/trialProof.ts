import { jobFor, type Job } from "./domain.ts";
import { modelState } from "./modelProof.ts";
import type { Round } from "./modelProtocol.ts";
import type { Variant } from "./contrast.ts";
import type { BotStore } from "./store.ts";
import { hash, need, protocolUUID, stale, text } from "./guards.ts";
import { harnessText } from "./harnessInput.ts";

type TrialRow = {
  engine: "deterministic" | "model";
  bot_id: string;
  mode: string;
  budget_k: number;
  ref_job_id: string;
  candidate_ids_json: string;
  contrast_summary_md: string;
  composed_md: string;
  adopted_variant: Variant;
};
type ChildRow = {
  job_id: string;
  summary_md: string;
  scope_role: string;
  action_id: string;
  receipt_json: string;
  output: string;
};

// The parent workspace can be retired. Bind the report to durable receipts,
// not live folders, and never make a mutable ticket status part of the proof.
const TRIAL_SQL = `SELECT t.bot_id, engine, mode, budget_k, ref_job_id, candidate_ids_json,
 contrast_summary_md, composed_md, adopted_variant
 FROM harness_trials t JOIN job_runs r ON t.root_job_id=r.job_id AND t.bot_id=r.bot_id
 WHERE trial_id=? AND t.root_job_id=? AND t.status='completed' AND r.depth=0
 AND r.root_job_id=r.job_id AND json_extract(r.scope_json,'$.harness')=t.trial_id`;
const CHILDREN_SQL = `SELECT j.job_id,j.summary_md,json_extract(j.scope_json,'$.role') scope_role,
 a.action_id,a.receipt_json,json_extract(a.receipt_json,'$.output') output
 FROM job_runs j JOIN action_executions a ON a.job_id=j.job_id
 WHERE j.parent_job_id=? AND j.root_job_id=j.parent_job_id AND j.bot_id=? AND j.depth=1
 AND j.status='completed' AND json_extract(j.scope_json,'$.harness')=?
 AND json_extract(j.scope_json,'$.effective')='L0_READONLY' AND j.workspace_mode='task_folder'
 AND a.bot_id=j.bot_id AND a.auth_generation=j.auth_generation AND a.ticket_id IS NULL
 AND a.action_kind='harness.probe' AND a.status='confirmed_success'
 AND json_extract(a.receipt_json,'$.id')=a.action_id AND json_extract(a.receipt_json,'$.via')='desktop'`;

export function readTrialProof(
  s: BotStore,
  trialId: string,
  rootId: string,
): {
  summary: string;
  variants: { id: Variant; output: string }[];
  digest: string;
  adopted: Variant;
  rounds?: Round[];
  lesson?: string;
} {
  need(protocolUUID(trialId) && protocolUUID(rootId), stale);
  const trial = s.get<TrialRow>(TRIAL_SQL, trialId, rootId);
  need(trial && protocolUUID(trial.bot_id) && protocolUUID(trial.ref_job_id), stale);
  const candidates: unknown = JSON.parse(trial.candidate_ids_json);
  need(
    Array.isArray(candidates) && candidates.length === 2 && candidates.every(protocolUUID),
    stale,
  );
  const [generalId, domainId] = candidates;
  need(
    generalId && domainId && new Set([rootId, trial.ref_job_id, generalId, domainId]).size === 4,
    stale,
  );
  if (trial.engine === "model") {
    const root = jobFor(s, rootId);
    const { result, chain } = modelState(s, root);
    const final = result?.rounds.at(-1);
    const summary = text(trial.contrast_summary_md, 1200, true);
    need(
      result &&
        final &&
        result.adopted === trial.adopted_variant &&
        result.composed === trial.composed_md &&
        (summary === result.summary || summary.startsWith(result.summary + "\n")),
      stale,
    );
    const variants: { id: Variant; output: string }[] = [
      { id: "reference", output: final.answers.reference },
      { id: "general", output: final.answers.general },
      { id: "domain", output: final.answers.domain },
      { id: "combined", output: final.composed },
    ];
    const digest = hash(
      JSON.stringify({
        v: 3,
        trialId,
        rootId,
        chain,
        summary,
        result,
        offer: JSON.parse(root.scope_json).offer,
      }),
    );
    return {
      summary,
      variants,
      digest,
      adopted: result.adopted,
      rounds: result.rounds,
      lesson: result.instruction,
    };
  }
  const rows = s.all<ChildRow>(CHILDREN_SQL, rootId, trial.bot_id, trialId);
  need(rows.length === 3, stale);
  const byJob = new Map(rows.map((row) => [row.job_id, row]));
  const expected: readonly { id: Exclude<Variant, "combined">; jobId: string }[] = [
    { id: "reference", jobId: trial.ref_job_id },
    { id: "general", jobId: generalId },
    { id: "domain", jobId: domainId },
  ];
  const variants: { id: Variant; output: string }[] = [];
  const actions: { role: Variant; jobId: string; actionId: string; receiptDigest: string }[] = [];
  for (const spec of expected) {
    const row = byJob.get(spec.jobId);
    need(row && row.scope_role === spec.id && protocolUUID(row.action_id), stale);
    const output = harnessText(row.summary_md);
    need(row.output === hash(output), stale);
    variants.push({ id: spec.id, output });
    actions.push({
      role: spec.id,
      jobId: spec.jobId,
      actionId: row.action_id,
      receiptDigest: hash(row.receipt_json),
    });
  }

  const summary = text(trial.contrast_summary_md, 1200, true);
  variants.push({ id: "combined", output: harnessText(trial.composed_md, 8192) });
  const digest = hash(
    JSON.stringify({
      v: 1,
      trialId,
      rootId,
      botId: trial.bot_id,
      mode: trial.mode,
      k: trial.budget_k,
      adopted: trial.adopted_variant,
      summary,
      variants,
      actions,
    }),
  );
  return { summary, variants, digest, adopted: trial.adopted_variant };
}
export function checkedTrialProof(s: BotStore, j: Job) {
  const scope = JSON.parse(j.scope_json);
  need(scope.role === "coordinator" && protocolUUID(scope.harness), stale);
  const proof = readTrialProof(s, scope.harness, j.job_id);
  need(
    proof.digest === scope.proof &&
      proof.variants.find((v) => v.id === proof.adopted)?.output === j.summary_md,
    stale,
  );
  return proof;
}
// Keep legacy reports readable, but do not authorize new writes or reuse
// from an evaluator that could discard nested obligations.
export const evaluatorVersion = 2;
export function validTrialProof(s: BotStore, j: Job) {
  try {
    if (JSON.parse(j.scope_json).offer?.evaluator !== evaluatorVersion) return false;
    checkedTrialProof(s, j);
    return true;
  } catch {
    return false;
  }
}
