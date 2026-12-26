import { isProbe, probeRoles } from "../../../../packages/contracts/src/sineHarness.ts";
import { evidenceProtocol } from "./evidencePolicy.ts";
import { validCheckpoint } from "./checkpoint.ts";
import { authorized, jobFor, transition, type Action, type Job, type Receipt } from "./domain.ts";
import { sameExperience } from "./experience.ts";
import { hash, need, stale } from "./guards.ts";
import { harnessText } from "./harnessInput.ts";
import { assertAction, claimAction, claimModel, localReceipt, settle } from "./ledger.ts";
import { beforeDelivery } from "./executions.ts";
import { finalRound } from "./modelProtocol.ts";
import { modelState, type ModelTurn } from "./modelProof.ts";
import type { BotEngine } from "./orchestrator.ts";
import { publishTrial } from "./reflection.ts";

function live(e: BotEngine, id: string) {
  const job = jobFor(e.s, id);
  need(
    job.status === "running" && authorized(e.s, job, e.provider) && validCheckpoint(e.s, job),
    stale,
  );
  return job;
}

// This is the local authorization receipt, never a provider receipt. Claim
// and settle it together before any process is created or any input is sent.
function grant(e: BotEngine, a: Action) {
  const { s } = e;
  const root = live(e, a.job_id);
  need(JSON.parse(root.scope_json).modelPlan?.protocol === evidenceProtocol, stale);
  if (a.status === "confirmed_success") return;
  const now = e.clock();
  const claimed = claimAction(s, root, e.provider, a, "harness.authorize", now);
  localReceipt(s, jobFor(s, a.job_id), claimed, now);
  const row = s.get<{ trial_id: string }>(
    "UPDATE harness_trials SET status='running',updated_at=? WHERE root_job_id=? AND engine='model' AND status='queued' RETURNING trial_id",
    now,
    root.job_id,
  );
  need(row, stale);
  s.event("harness_trial", row.trial_id, "running", now);
}

function advance(e: BotEngine, rootId: string) {
  const { s } = e,
    now = e.clock(),
    root = live(e, rootId);
  const { plan, result, next, jobs } = modelState(s, root);
  if (result) {
    for (const worker of plan.workers) {
      const control = live(e, worker.analysis);
      transition(s, control, "completed", now);
    }
    const answers = finalRound(result).answers;
    publishTrial(
      e,
      root,
      plan,
      { ...result, recipes: [] },
      probeRoles.map((role) => answers[role]),
      now,
      plan.overCapacity,
    );
    return [];
  }
  // A durable unfinished claim may have reached the provider. Never retry it.
  need(
    next.every((t) => {
      const job = jobs.get(t.jobId);
      return !t.action && job && validCheckpoint(s, job);
    }) && sameExperience(s, root.bot_id, plan.prior),
    stale,
  );
  return next;
}

// Claim only this turn, immediately before preparing its process. A synchronous
// failure can cancel the rest of the batch before they acquire ledger rows.
function claimTurn(e: BotEngine, turn: ModelTurn) {
  const s = e.s;
  const job = jobFor(s, turn.jobId);
  if (job.status === "cancelled") return;
  const now = e.clock();
  need(validCheckpoint(s, job), stale);
  if (job.status === "queued") transition(s, job, "running", now);
  const j = live(e, turn.jobId);
  return { j, action: claimModel(s, j, e.provider, turn, now) };
}

function fail(e: BotEngine, rootId: string) {
  const root = jobFor(e.s, rootId);
  if (root.status !== "running") return;
  const now = e.clock();
  const pending = e.s.get<{ action_id: string }>(
    "UPDATE action_executions SET status='cancelled',updated_at=? WHERE job_id=? AND action_kind='harness.authorize' AND status='pending_exec' RETURNING action_id",
    now,
    rootId,
  );
  if (pending) e.s.event("action", pending.action_id, "cancelled", now);
  transition(e.s, root, "failed", now, "probe");
}

function record(
  e: BotEngine,
  turn: ModelTurn,
  a: Action,
  receipt: Receipt | undefined,
  started: boolean,
) {
  const { s } = e,
    now = e.clock(),
    j = jobFor(s, a.job_id);
  if (j.status !== "running") return;
  const root = live(e, j.root_job_id);
  assertAction(s, j, e.provider, a, "harness.model");
  const input = hash(turn.prompt);
  let data: string | null = null,
    ok = false;
  if (!started)
    data = JSON.stringify({ id: a.action_id, via: "desktop", input, outcome: "not_sent" });
  else if (
    receipt &&
    (receipt.outcome === "success" || receipt.outcome === "failed") &&
    typeof receipt.id === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/u.test(receipt.id)
  ) {
    // Ephemeral trial threads are never resumed. A digest binds the
    // provider's opaque identifier without persisting it as display text.
    const id = hash(receipt.id);
    const { reply } = receipt;
    const output = typeof reply === "string" ? hash(reply) : undefined;
    data = JSON.stringify({ id, input, output, outcome: "failed" });
    if (receipt.outcome === "success" && typeof reply === "string") {
      // Validate the prospective reply before storing it. Failed validation
      // retains only audit hashes, never untrusted text or parser errors.
      try {
        if (isProbe(turn.phase)) harnessText(reply);
        modelState(s, root, { id: a.action_id, reply });
        data = JSON.stringify({ id, input, output, outcome: "success", reply });
        ok = true;
      } catch {
        /* Rejected output cannot advance this plan. */
      }
    }
  }
  need(settle(s, j, a, now, data, ok), stale);
  if (!ok) {
    if (data) transition(s, j, "failed", now, "provider");
    else transition(s, j, "needs_verification", now, "unknown");
    fail(e, j.root_job_id);
  } else if (isProbe(turn.phase)) {
    s.run("UPDATE job_runs SET summary_md=? WHERE job_id=?", receipt!.reply!, j.job_id);
    transition(s, j, "completed", now);
  }
}

async function send(e: BotEngine, rootId: string, turn: ModelTurn) {
  const { s } = e;
  if (e.closing) return;
  let claimed;
  try {
    claimed = s.tx(() => claimTurn(e, turn));
  } catch {
    // Stop siblings now, before Promise.all observes a rejected promise.
    s.tx(() => fail(e, rootId));
    return;
  }
  if (!claimed) return;
  const { j, action } = claimed;
  let receipt: Receipt | undefined;
  let started = false;
  try {
    const input: Job = { ...j, input_prompt: turn.prompt, objective_digest: hash(turn.prompt) };
    const worker = e.provider.prepare(input);
    const stopped = Promise.withResolvers<undefined>();
    e.workers.set(j.job_id, {
      send: worker.send,
      release() {
        stopped.resolve(undefined);
        worker.release();
      },
    });
    live(e, j.job_id);
    started = true;
    receipt = await Promise.race([worker.send(action), stopped.promise]);
  } catch (error) {
    if (error === beforeDelivery) started = false;
  } finally {
    e.release(j.job_id);
  }
  if (!e.closing) s.tx(() => record(e, turn, action, receipt, started));
}

export async function runModel(e: BotEngine, a: Action) {
  const { s } = e;
  try {
    s.tx(() => grant(e, a));
    while (!e.closing) {
      const batch = s.tx(() => advance(e, a.job_id));
      if (!batch.length) return;
      await Promise.all(batch.map((turn) => send(e, a.job_id, turn)));
    }
  } catch {
    // The existing descendant stop path converts every unreceipted send
    // to outcome_unknown and kills each outstanding process group.
    if (!e.closing) s.tx(() => fail(e, a.job_id));
  }
}
