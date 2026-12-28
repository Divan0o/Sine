import { reviewMaterial, type RepairScope } from "./projectEvidence.ts";
import { Schema } from "effect";
import { actionDigests, checkedHistory } from "./checkpoint.ts";
import { liveDelivery } from "./deliveryAccess.ts";
import { jobFor, type Job, type Provider } from "./domain.ts";
import { hash, need, stale, text, invalid } from "./guards.ts";
import { structured } from "./modelProtocol.ts";
import { teamReady, type Team, type Plan } from "./projectPlan.ts";
import type { BotStore } from "./store.ts";

export type Run = {
  root: string;
  state: string;
  paused: number;
  revision: number;
  round: number;
  issue: string;
  config: string;
};
export type Step = {
  root: string;
  round: number;
  attempt: number;
  role: string;
  bot: string;
  job: string | null;
  state: string;
  edge: string | null;
  delivery: string | null;
  candidate: string | null;
  preview: string | null;
};
export function project(s: BotStore, id: string) {
  const r = s.get<Run>("SELECT * FROM project_runs WHERE root=?", id);
  need(r, stale);
  return r;
}
export function steps(s: BotStore, r: Run) {
  return s.all<Step>(
    "SELECT * FROM project_steps WHERE root=? AND round=? AND state!='superseded' ORDER BY role",
    r.root,
    r.round,
  );
}
export function planFor(s: BotStore, r: Run): Plan {
  const p = s.get<{ body: string; digest: string }>(
    "SELECT * FROM project_plans WHERE root=? AND version=1",
    r.root,
  );
  need(p && p.digest === hash(r.config + p.body), stale);
  return JSON.parse(p.body);
}
export function product(s: BotStore, job: string) {
  const j = jobFor(s, job);
  const actions = checkedHistory(s, j);
  const a = actions.at(-1);
  need(
    j.status === "completed" &&
      j.summary_md &&
      a?.action_kind === "provider.send" &&
      a.status === "confirmed_success" &&
      a.ticket_id &&
      a.payload_sha256 === hash(a.payload_json) &&
      JSON.parse(a.payload_json).objective === j.objective_digest &&
      s.get(
        "SELECT 1 FROM approval_tickets WHERE ticket_id=? AND job_id=? AND status='approved' AND payload_sha256=? AND decided_via='desktop'",
        a.ticket_id,
        job,
        a.payload_sha256,
      ),
    stale,
  );
  const receipt = JSON.parse(a.receipt_json!);
  need(
    receipt.artifact === "valid" &&
      receipt.id !== "manual" &&
      !receipt.via &&
      receipt.reply === j.summary_md,
    invalid,
  );
  return j.summary_md;
}
function proof(s: BotStore, j: Job) {
  const scope = JSON.parse(j.scope_json);
  if (scope.project === "I") {
    const a = checkedHistory(s, j).filter((a) => a.action_kind !== "worktree.merge");
    const receipt = JSON.parse(a.at(-1)?.receipt_json ?? "null");
    need(
      a.every(
        (v) =>
          v.payload_sha256 === hash(v.payload_json) &&
          s.get(
            "SELECT 1 FROM approval_tickets WHERE ticket_id=? AND job_id=? AND status='approved' AND payload_sha256=? AND decided_via='desktop'",
            v.ticket_id,
            j.job_id,
            v.payload_sha256,
          ),
      ),
      stale,
    );
    need(
      a.length === 2 &&
        a[0]?.action_kind === "worktree.apply" &&
        a[1]?.action_kind === "sandbox.run" &&
        a.every((v) => v.status === "confirmed_success" && !!v.ticket_id) &&
        receipt?.exitCode === 0 &&
        receipt.tree === scope.workerPatch.tree &&
        scope.workerPatch.appliedTree === receipt.tree &&
        scope.change?.head === scope.workerPatch.baseHead,
      stale,
    );
    return hash(JSON.stringify([scope.change, scope.workerPatch.tree, actionDigests(a)]));
  }
  return hash(JSON.stringify([product(s, j.job_id), j.checkpoint_json]));
}
export function freeze(s: BotStore, r: Run, consumer: string, id: string) {
  const j = jobFor(s, id);
  need(j.root_job_id === r.root, stale);
  const edge = s.get<{ edge_id: string; edge_rev: number }>(
    "SELECT edge_id,edge_rev FROM form_deliveries WHERE id=?",
    JSON.parse(j.scope_json).delivery ?? "",
  );
  s.run(
    "INSERT INTO project_inputs VALUES(?,?,?,?,?,?,?,?,?)",
    r.root,
    r.round,
    consumer,
    id,
    j.bot_id,
    j.auth_generation,
    proof(s, j),
    edge?.edge_id ?? null,
    edge?.edge_rev ?? null,
  );
}
export function projectReady(s: BotStore, r: Run, provider?: Provider) {
  const t: Team = JSON.parse(r.config);
  need(!r.paused && !["cancelled", "failed", "completed"].includes(r.state), stale);
  teamReady({ s, provider }, t);
  if (r.state !== "planning" && r.state !== "attention") planFor(s, r);
  // All inputs in this small, bounded DAG remain dependencies, including a
  // previous review used to request corrections. A reused result never moves.
  const inputs = s.all<{
    source: string;
    bot: string;
    generation: number;
    evidence: string;
    edge: string | null;
    edge_rev: number;
  }>("SELECT * FROM project_inputs WHERE root=?", r.root);
  const seen = new Map<string, string>();
  for (const i of inputs) {
    const j = jobFor(s, i.source);
    need(
      j.root_job_id === r.root &&
        j.bot_id === i.bot &&
        j.auth_generation === i.generation &&
        (!i.edge ||
          s.get(
            "SELECT 1 FROM card_edges WHERE edge_id=? AND revision=? AND enabled=1",
            i.edge,
            i.edge_rev,
          )) &&
        liveDelivery(s, j),
      stale,
    );
    if (!seen.has(i.source)) seen.set(i.source, proof(s, j));
    need(seen.get(i.source) === i.evidence, stale);
  }
}
// Bind the final authority to this exact plan, round, contributing receipts,
// reviewer findings and the complete displayed diff. A replacement ticket may
// reuse this evidence, but it cannot authorize a different candidate.
export function releaseDigest(s: BotStore, r: Run, step: Step) {
  const t: Team = JSON.parse(r.config);
  const rows = findings(s, r);
  need(
    rows.length === t.workers.length &&
      rows.every((a, i) => a.owner === t.workers[i]?.alias && a.severity === "pass"),
    stale,
  );
  const inputs = s.all(
    "SELECT * FROM project_inputs WHERE root=? ORDER BY round,consumer,source",
    r.root,
  );
  return hash(
    JSON.stringify([
      r.root,
      r.round,
      r.config,
      planFor(s, r),
      inputs,
      rows,
      step.candidate,
      step.preview,
    ]),
  );
}
export function projectAction(s: BotStore, j: Job, kind: string, provider?: Provider) {
  const scope = JSON.parse(j.scope_json);
  if (!scope.project) return;
  const r = project(s, j.root_job_id);
  projectReady(s, r, provider);
  const row = steps(s, r).find((x) => x.job === j.job_id);
  if (scope.project === "R") {
    need(j.job_id === r.root && r.state === "planning" && kind === "provider.send", stale);
    return;
  }
  need(row && row.bot === j.bot_id && row.role === scope.project, stale);
  if (scope.project !== "I") {
    need(
      kind === "provider.send" && r.state === (row.role === "V" ? "reviewing" : "working"),
      stale,
    );
    return;
  }
  const team: Team = JSON.parse(r.config);
  const base = scope.base;
  need(
    scope.workerPatch &&
      !scope.verificationOf &&
      base?.branch === team.branch &&
      base.head === team.base &&
      base.identity === team.identity &&
      base.repo === team.repo,
    stale,
  );
  if (kind !== "worktree.merge") {
    need(r.state === "integrating" && ["worktree.apply", "sandbox.run"].includes(kind), stale);
    return;
  }
  const count = (consumer: string) =>
    s.get<{ n: number }>(
      "SELECT count(*) n FROM project_inputs WHERE root=? AND round=? AND consumer=?",
      r.root,
      r.round,
      consumer,
    )!.n;
  need(
    r.state === "merge" &&
      row.state === "approved_review" &&
      scope.releaseDigest === releaseDigest(s, r, row) &&
      count("I") === team.workers.length &&
      count("V") === 1 &&
      count("release") === 1 &&
      !s.get(
        "SELECT 1 FROM project_findings WHERE root=? AND round=? AND severity!='pass'",
        r.root,
        r.round,
      ) &&
      !s.get(
        "SELECT 1 FROM job_runs j JOIN action_executions a USING(job_id) WHERE j.root_job_id=? AND a.status='outcome_unknown'",
        r.root,
      ) &&
      scope.change?.branch === team.branch &&
      scope.change.head === team.base &&
      scope.change.identity === team.identity &&
      scope.change.repo === team.repo &&
      row.candidate === scope.workerPatch.tree &&
      hash(scope.workerPatch.patch) === scope.workerPatch.patchHash,
    stale,
  );
}

const report = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      worker: Schema.Literals(["A", "B", "C"]),
      verdict: Schema.Literals(["pass", "P1", "P2", "uncertain"]),
      ac: Schema.String,
      ref: Schema.String,
      method: Schema.String,
      basis: Schema.String,
      note: Schema.String,
      resolves: Schema.String,
      impact: Schema.Literals(["independent", "linked"]),
    }),
  ),
});
export type Finding = { issue: string; owner: string; severity: string; finding: string };
export function findings(s: BotStore, r: Run, round = r.round) {
  return s.all<Finding>(
    "SELECT issue,owner,severity,finding FROM project_findings WHERE root=? AND round=? ORDER BY owner",
    r.root,
    round,
  );
}
export function reviewInput(
  s: BotStore,
  r: Run,
  t: Team,
  authors: Step[],
  code?: { tree: string; patch: string },
) {
  const prior = findings(s, r, r.round - 1).filter((f) => f.severity !== "pass");
  const plan = planFor(s, r);
  const repairs: RepairScope = new Map();
  if (r.round === 2) {
    // Rebuild from the frozen v1 review and receipts, never from UI labels.
    const first = steps(s, { ...r, round: 1 });
    const reviewer = first.find((x) => x.role === "V");
    need(reviewer?.job, stale);
    const { items } = structured(report, product(s, reviewer.job));
    const original = t.workers.map((w) => {
      const priorAuthor = first.find((x) => x.role === w.alias);
      need(priorAuthor?.job, stale);
      return product(s, priorAuthor.job);
    });
    const candidate = candidateCode(
      s,
      first.find((x) => x.role === "I"),
    );
    if (code) need(candidate && code.tree !== candidate.tree, stale);
    const { refs } = reviewMaterial(t, plan, r.root, 1, [], original, candidate);
    for (const item of items) {
      if (item.verdict !== "P1" && item.verdict !== "P2") continue;
      const ref = refs.get(item.ref);
      need(ref && ref.owner === item.worker, stale);
      const previous = new Set<string>();
      for (const row of refs.values())
        if (row.owner === ref.owner && row.path === ref.path) previous.add(row.content);
      repairs.set(item.worker, { path: ref.path, previous });
    }
  }
  return reviewMaterial(
    t,
    plan,
    r.root,
    r.round,
    prior.map((f) => f.issue + " " + f.finding),
    authors.map((a) => product(s, a.job!)),
    code,
    repairs,
  );
}
export function candidateCode(s: BotStore, candidate?: Step) {
  if (!candidate?.job) return;
  const { workerPatch } = JSON.parse(jobFor(s, candidate.job).scope_json);
  need(
    workerPatch.tree === candidate.candidate && hash(workerPatch.patch) === workerPatch.patchHash,
    stale,
  );
  return { tree: workerPatch.tree as string, patch: workerPatch.patch as string };
}

function reasoning(input: string) {
  const v = text(input, 120).trim();
  need(new Set(v.match(/[\p{L}\d]/gu)).size >= 5, invalid);
  return v;
}
export function evaluate(s: BotStore, r: Run, review: string, authors: Step[], candidate?: Step) {
  const { items } = structured(report, product(s, review));
  const prior = findings(s, r, r.round - 1);
  const { refs } = reviewInput(s, r, JSON.parse(r.config), authors, candidateCode(s, candidate));
  need(items.length === authors.length, invalid);
  return items.map((v, i) => {
    const author = authors[i]!;
    const old = prior.find((f) => f.owner === author.role && f.severity !== "pass");
    const ref = refs.get(v.ref);
    need(
      v.worker === author.role &&
        v.ac === "AC-" + author.role &&
        ref?.owner === author.role &&
        v.resolves === (old?.issue ?? "none"),
      invalid,
    );
    const linked =
      v.verdict === "pass" && items.some((x) => x.verdict !== "pass") && v.impact !== "independent";
    const note = reasoning(v.note),
      method = reasoning(v.method),
      basis = reasoning(v.basis);
    need(note !== method && method !== basis && note !== basis, invalid);
    const finding = text(
      (linked ? "依赖影响未排除，需一并复查。" : "") +
        v.ac +
        " · " +
        (ref.path || "文本") +
        " 第 " +
        ref.line +
        " 行 · " +
        v.ref +
        " · " +
        note +
        " · 复验 " +
        method +
        " · 影响 " +
        basis,
      720,
    );
    return {
      issue: old?.issue ?? "F-" + author.role,
      owner: author.role,
      severity: linked ? "uncertain" : v.verdict,
      finding,
    };
  });
}
