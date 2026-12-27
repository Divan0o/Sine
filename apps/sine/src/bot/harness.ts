import { editableBot } from "./domain.ts";
import { trialLimits, probeRoles } from "../../../../packages/contracts/src/sineHarness.ts";
import { evidenceProtocol } from "./evidencePolicy.ts";
import { requestApproval } from "./approvals.ts";
import { library, type Experience } from "./experience.ts";
import { modelConsent } from "./modelProof.ts";
import type { ModelPlan, Role, ProbeRole } from "./modelProtocol.ts";
import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import { prepareProbe, type ProbeInput, variantLabels } from "./contrast.ts";
import { actionsFor, authorized, botFor, jobFor, sameBinding, transition } from "./domain.ts";
import {
  hash,
  invalid,
  need,
  protocolUUID,
  stale,
  unavailable,
  safeIssue,
  experienceFull,
} from "./guards.ts";
import {
  decodeEvo,
  decodeTrial,
  harnessText,
  requestHash,
  sourceStatusSql,
} from "./harnessInput.ts";
import { assertAction, claimAction, settle, stageProbe } from "./ledger.ts";
import type { BotEngine } from "./orchestrator.ts";
import { NodeCrypto } from "./platform.ts";
import { fitsBudget } from "./policy.ts";
import { composeTrial } from "./reflection.ts";

type TrialInput = ReturnType<typeof decodeTrial>;
type ProbePlan = ReturnType<typeof prepareProbe>;
type TrialRow = { trial_id: string; root_job_id: string; status: string };
type RunCtx = {
  trialId: string;
  rootId: string;
  childIds: string[];
  planHashes: string[];
  plans: ProbePlan[];
  input: ProbeInput;
  overCapacity: boolean;
  p: TrialInput;
};

const PROBE_KIND = "harness.probe";

function parseObject(raw: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function fanoutLimit(raw: string): number | undefined {
  const obj = parseObject(raw);
  need(obj !== undefined, invalid);
  const f = obj.fanout;
  need(f === undefined || typeof f === "number", invalid);
  return f;
}

function trialFor(e: BotEngine, trialId: string): TrialRow | undefined {
  return e.s.get<TrialRow>(
    "SELECT trial_id, root_job_id, status FROM harness_trials WHERE trial_id=?",
    trialId,
  );
}

function isCoordScope(raw: string, trialId: string): boolean {
  const sc = parseObject(raw);
  return sc?.harness === trialId && sc.role === "coordinator" && sc.effective === "L0_READONLY";
}

function isChildScope(raw: string, trialId: string, role: ProbeRole, planHash: string): boolean {
  const sc = parseObject(raw);
  return (
    sc?.harness === trialId &&
    sc.role === role &&
    sc.effective === "L0_READONLY" &&
    sc.plan === planHash
  );
}

function sourceDraft(
  e: BotEngine,
  botId: string,
  gen: number,
  jobId: string | undefined,
  model: boolean,
): string {
  need(jobId, invalid);
  const src = jobFor(e.s, jobId);
  const source = e.s.get<{ state: string | null }>(
    `SELECT ${sourceStatusSql} state FROM job_runs j WHERE j.job_id=?`,
    jobId,
  );
  need(
    src.bot_id === botId &&
      src.auth_generation === gen &&
      source?.state === "available" &&
      (model ? sameBinding(src, botFor(e.s, botId)) : authorized(e.s, src, e.provider)),
    stale,
  );
  return harnessText(src.summary_md, trialLimits.input);
}

function failTrial(e: BotEngine, rootId: string) {
  const root = jobFor(e.s, rootId);
  if (root.status === "running" || root.status === "queued")
    transition(e.s, root, "failed", e.clock(), "probe");
}

function currentRoot(e: BotEngine, ctx: RunCtx) {
  const root = jobFor(e.s, ctx.rootId);
  need(
    root.status === "running" &&
      isCoordScope(root.scope_json, ctx.trialId) &&
      authorized(e.s, root, e.provider) &&
      validCheckpoint(e.s, root),
    stale,
  );
  return root;
}

function currentChild(e: BotEngine, ctx: RunCtx, i: number) {
  const id = ctx.childIds[i],
    spec = probeRoles[i],
    digest = ctx.planHashes[i];
  need(id && spec && digest, invalid);
  const child = jobFor(e.s, id);
  need(
    child.bot_id === ctx.p.botId &&
      child.parent_job_id === ctx.rootId &&
      child.root_job_id === ctx.rootId &&
      child.depth === 1 &&
      isChildScope(child.scope_json, ctx.trialId, spec, digest) &&
      authorized(e.s, child, e.provider) &&
      validCheckpoint(e.s, child),
    stale,
  );
  return child;
}

async function runChild(e: BotEngine, ctx: RunCtx, i: number) {
  const plan = ctx.plans[i];
  need(!e.closing && plan && hash(JSON.stringify(plan)) === ctx.planHashes[i], stale);
  const { s } = e;
  const { child, claimed } = s.tx(() => {
    currentRoot(e, ctx);
    const child = currentChild(e, ctx, i),
      now = e.clock();
    need(child.status === "queued", stale);
    transition(s, child, "running", now);
    const staged = stageProbe(s, jobFor(s, child.job_id), now);
    const claimed = claimAction(s, jobFor(s, child.job_id), e.provider, staged, PROBE_KIND, now);
    return { child, claimed };
  });
  const output = harnessText(await e.sandbox.contrast(child.workspace_path, child.job_id, plan));
  need(!e.closing, stale);
  return s.tx(() => {
    currentRoot(e, ctx);
    const j = currentChild(e, ctx, i),
      now = e.clock();
    assertAction(s, j, e.provider, claimed, PROBE_KIND);
    const receipt = JSON.stringify({ id: claimed.action_id, via: "desktop", output: hash(output) });
    need(settle(s, j, claimed, now, receipt, true), stale);
    s.run("UPDATE job_runs SET summary_md=? WHERE job_id=?", output, j.job_id);
    transition(s, j, "completed", now);
    return output;
  });
}

function finalizeTrial(e: BotEngine, ctx: RunCtx, outputs: readonly string[]) {
  e.s.tx(() => {
    const root = currentRoot(e, ctx);
    for (const [i, out] of outputs.entries()) {
      const child = currentChild(e, ctx, i);
      const a = actionsFor(e.s, child.job_id).at(-1);
      need(
        child.status === "completed" &&
          child.summary_md === out &&
          a?.action_kind === PROBE_KIND &&
          a.status === "confirmed_success" &&
          a.receipt_json &&
          parseObject(a.receipt_json)?.output === hash(out),
        stale,
      );
    }
    need(outputs.length === probeRoles.length, invalid);
    composeTrial(e, root, ctx.p, ctx.input, outputs, e.clock(), ctx.overCapacity);
  });
}

async function runTrial(e: BotEngine, ctx: RunCtx) {
  const inFlight: Promise<string>[] = [];
  if (e.closing) return;
  try {
    e.s.tx(() => {
      currentRoot(e, ctx);
      const now = e.clock();
      need(
        e.s.run(
          "UPDATE harness_trials SET status='running',updated_at=? WHERE trial_id=? AND status='queued'",
          now,
          ctx.trialId,
        ) === 1,
        stale,
      );
      e.s.event("harness_trial", ctx.trialId, "running", now);
    });
    for (const i of probeRoles.keys()) {
      const task = runChild(e, ctx, i);
      inFlight.push(task);
      if (ctx.p.mode === "sequential") await task;
    }
    const outputs = await Promise.all(inFlight);
    if (!e.closing) finalizeTrial(e, ctx, outputs);
  } catch {
    if (!e.closing) e.s.tx(() => failTrial(e, ctx.rootId));
    await Promise.allSettled(inFlight);
  }
}

export function setEvoEnabled(e: BotEngine, raw: unknown): string {
  const p = decodeEvo(raw);
  return e.s.tx(() => {
    const b = editableBot(e.s, p.botId);
    need(b.role !== "worker", invalid);
    need(b.auth_generation === p.generation, stale);
    need(p.enabled ? b.status === "active" : b.status === "active" || b.status === "paused", stale);
    const now = e.clock();
    e.s.run(
      "UPDATE bots SET evo_enabled=?, updated_at=? WHERE bot_id=? AND auth_generation=?",
      p.enabled ? 1 : 0,
      now,
      b.bot_id,
      b.auth_generation,
    );
    e.s.event("bot", b.bot_id, p.enabled ? "evo_enabled" : "evo_disabled", now);
    if (!p.enabled) {
      const roots = e.s.all<{ root_job_id: string }>(
        "SELECT DISTINCT t.root_job_id FROM harness_trials t JOIN job_runs j ON j.job_id=t.root_job_id WHERE t.bot_id=? AND j.bot_id=t.bot_id AND (t.status IN ('queued','running') OR j.status IN ('queued','running','needs_approval'))",
        b.bot_id,
      );
      for (const r of roots) e.stop(r.root_job_id, now);
    }
    return b.bot_id;
  });
}

export function startTrial(e: BotEngine, raw: unknown): string {
  const p = decodeTrial(raw);
  const res = e.s.tx(() => {
    need(!e.closing, unavailable);
    const req = requestHash(p);
    const b = botFor(e.s, p.botId);
    need(b.status === "active" && b.auth_generation === p.generation, stale);
    need(b.evo_enabled === 1 || p.once, invalid);
    const dup = e.s.get<{ bot_id: string; scope_json: string }>(
      "SELECT bot_id, scope_json FROM job_runs WHERE idempotency_key=?",
      p.key,
    );
    if (dup) {
      const sc = parseObject(dup.scope_json);
      need(
        dup.bot_id === b.bot_id &&
          sc?.role === "coordinator" &&
          sc.request === req &&
          protocolUUID(sc.harness),
        invalid,
      );
      return { deferred: true as const, trialId: sc.harness as string };
    }
    need(
      fitsBudget(
        1,
        0,
        fanoutLimit(b.budget_json),
        p.engine === "model" ? trialLimits.workersPerRound * p.k : probeRoles.length,
      ),
      invalid,
    );
    if (p.target === "prompt_template") {
      need(p.routineId, invalid);
      need(
        e.s.get<{ routine_id: string }>(
          "SELECT routine_id FROM bot_routines WHERE routine_id=? AND bot_id=? AND auth_generation=?",
          p.routineId,
          b.bot_id,
          b.auth_generation,
        ),
        stale,
      );
    }
    // Model trials collect consent against the stored binding only. A live
    // provider connection is neither queried nor prepared at enrollment.
    const model = p.engine === "model";
    need(sameBinding(b, model ? b : e.provider.binding(b.provider_id, b.model_id)), unavailable);
    const source = p.jobId ? sourceDraft(e, b.bot_id, b.auth_generation, p.jobId, model) : p.draft;
    let prior: ProbeInput["prior"] = [],
      experience: Experience | null = null,
      omittedExperience = false,
      overCapacity = false;
    if (b.autonomy_tier !== "L0_READONLY") {
      try {
        const approved = library(e.s, b.bot_id, !model);
        omittedExperience = approved.omitted;
        prior = approved.recipes;
        experience = approved.prior;
      } catch (error) {
        if (safeIssue(error) !== experienceFull) throw error;
        overCapacity = true;
      }
    }
    const trialId = NodeCrypto.randomUUID(),
      now = e.clock();
    const rootEffort = "default";
    const rootId = e.enqueue({
      botId: b.bot_id,
      key: p.key,
      prompt: "行为对照",
      ...(model ? { thinking_level: rootEffort } : {}),
    });
    need(!model || jobFor(e.s, rootId).thinking_level === rootEffort, stale);
    const scope = {
      harness: trialId,
      role: "coordinator",
      effective: "L0_READONLY",
      request: req,
      target: p.target,
      ...(omittedExperience ? { omittedExperience } : {}),
      ...(!model && prior.length ? { experienceDigest: experience?.fileSha256 } : {}),
    };
    const child = (role: Role, title: string, proof: { round: number } | { plan: string }) => {
      const id = e.enqueue({
        botId: b.bot_id,
        key: NodeCrypto.randomUUID(),
        prompt: title,
        ...(model ? { thinking_level: rootEffort } : {}),
      });
      e.s.run(
        "UPDATE job_runs SET scope_json=?,parent_job_id=?,root_job_id=?,depth=1 WHERE job_id=?",
        JSON.stringify({ harness: trialId, role, effective: "L0_READONLY", ...proof }),
        rootId,
        rootId,
        id,
      );
      const j = jobFor(e.s, id);
      need(
        model
          ? sameBinding(j, b) && j.thinking_level === rootEffort
          : authorized(e.s, j, e.provider),
        stale,
      );
      saveCheckpoint(e.s, j);
      return id;
    };
    const queue = (ids: string[], modelPlan?: ModelPlan) => {
      need(ids[0] && ids.length === 3, invalid);
      e.s.run(
        "UPDATE job_runs SET scope_json=? WHERE job_id=?",
        JSON.stringify({ ...scope, modelPlan }),
        rootId,
      );
      let root = jobFor(e.s, rootId);
      need(model ? sameBinding(root, b) : authorized(e.s, root, e.provider), stale);
      transition(e.s, root, "running", now);
      root = jobFor(e.s, rootId);
      saveCheckpoint(e.s, root);
      e.s.run(
        "INSERT INTO harness_trials (trial_id,root_job_id,bot_id,mode,budget_k,status,ref_job_id,candidate_ids_json,created_at,updated_at,engine) VALUES (?,?,?,?,?,'queued',?,?,?,?,?)",
        trialId,
        rootId,
        b.bot_id,
        p.mode,
        p.k,
        ids[0],
        JSON.stringify(ids.slice(1)),
        now,
        now,
        p.engine,
      );
      e.s.event("harness_trial", trialId, "queued", now);
      if (modelPlan)
        requestApproval(e.s, root, now, undefined, {
          kind: "harness.authorize",
          preview: modelConsent(root, modelPlan),
        });
    };
    if (p.engine === "model") {
      const goal = harnessText(
        p.goal ?? (p.jobId ? jobFor(e.s, p.jobId).input_prompt : source),
        trialLimits.input,
      );
      const history = p.jobId || p.goal ? (source ?? "") : "";
      const workers = Array.from({ length: p.k }, (_, i) => {
        const round = i + 1;
        const lane = (role: Role, title: string) =>
          child(role, title + " · 第 " + round + " 轮", { round });
        return {
          analysis: lane("analysis", "策略与核对"),
          reference: lane("reference", variantLabels.reference),
          general: lane("general", variantLabels.general),
          domain: lane("domain", variantLabels.domain),
        };
      });
      const last = workers.at(-1)!;
      queue([last.reference, last.general, last.domain], {
        protocol: evidenceProtocol,
        goal,
        history,
        material: p.material,
        checks: p.checks,
        prior: experience,
        writable: b.autonomy_tier !== "L0_READONLY",
        overCapacity,
        target: p.target,
        ...(p.routineId ? { routineId: p.routineId } : {}),
        mode: p.mode,
        k: p.k,
        workers,
      });
      return { deferred: true as const, trialId };
    }
    const input: ProbeInput = {
      draft: harnessText(source),
      material: p.material,
      checks: p.checks,
      prior,
    };
    const plans = probeRoles.map((spec) => prepareProbe(input, spec, p.k));
    const planHashes = plans.map((plan) => hash(JSON.stringify(plan)));
    const childIds = probeRoles.map((spec, i) =>
      child(spec, variantLabels[spec], { plan: planHashes[i]! }),
    );
    queue(childIds);
    return {
      deferred: false as const,
      trialId,
      ctx: { trialId, rootId, childIds, planHashes, plans, input, overCapacity, p },
    };
  });
  if (!res.deferred) {
    // All child workspace leases outlive composition and its receipt checks.
    const ids = [res.ctx.rootId, ...res.ctx.childIds];
    const work = Promise.resolve()
      .then(() => runTrial(e, res.ctx))
      .catch(() => {
        for (const id of ids) e.release(id);
      })
      .finally(() => {
        for (const id of ids) if (e.active.get(id) === work) e.active.delete(id);
      });
    for (const id of ids) e.active.set(id, work);
  }
  return res.trialId;
}

export function cancelTrial(e: BotEngine, trialId: string): void {
  need(protocolUUID(trialId), invalid);
  e.s.tx(() => {
    const t = trialFor(e, trialId);
    need(t, invalid);
    if (t.status !== "queued" && t.status !== "running") return;
    const root = jobFor(e.s, t.root_job_id);
    if (root.status !== "queued" && root.status !== "running" && root.status !== "needs_approval")
      return;
    e.stop(t.root_job_id, e.clock());
  });
}

// The input material lived only in memory. Never dispatch an interrupted
// probe as a normal provider job, or replay it on the user's behalf.
export function recoverTrials(e: BotEngine) {
  e.s.tx(() => {
    // Old approvals did not bind a constrained reflection. Keep completed
    // history readable but never continue a superseded model plan.
    for (const row of e.s.all<{ root_job_id: string }>(
      `SELECT t.root_job_id FROM harness_trials t JOIN job_runs j ON j.job_id=t.root_job_id
       WHERE t.engine='model' AND json_extract(j.scope_json,'$.modelPlan.protocol') IS NOT ?
       AND (j.status='needs_approval' OR (j.status='running' AND t.status IN ('queued','running')))`,
      evidenceProtocol,
    ))
      if (!e.active.has(row.root_job_id)) e.stop(row.root_job_id, e.clock());
    for (const row of e.s.all<TrialRow>(
      "SELECT root_job_id FROM harness_trials WHERE engine='deterministic' AND status IN ('queued','running')",
    ))
      if (!e.active.has(row.root_job_id)) failTrial(e, row.root_job_id);
  });
}
