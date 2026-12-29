import { supportedBot } from "./domain.ts";
import { project, projectReady, type Run, type Step } from "./projectReview.ts";
import { isTrialRef, liveDelivery } from "./deliveryAccess.ts";
export { liveDelivery } from "./deliveryAccess.ts";
import {
  formBody,
  readEvidence,
  prepareBinding,
  sourceBinding,
  verifiedTree,
  type SourceSelection,
} from "./deliveryEvidence.ts";
import { NodeCrypto, type NodeSqlite } from "./platform.ts";
import {
  authorized,
  actionsFor,
  botFor,
  delegable,
  isTrialJob,
  jobFor,
  tier,
  transition,
  type Job,
} from "./domain.ts";
import { createReceiver, bindAttempt } from "./cards.ts";
import { isUnusedManualDraft } from "./draftCards.ts";
import { digestLabel, OID, hash, invalid, need, protocolUUID, stale, text } from "./guards.ts";
import { sourceStatusSql } from "./harnessInput.ts";
import { canTrigger } from "./taskLinks.ts";
import { usedBudget, planHandoff } from "./policy.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { BotStore } from "./store.ts";

const uuid = () => NodeCrypto.randomUUID();
export const deliverySchema = `

CREATE TABLE form_submissions(
 id TEXT PRIMARY KEY, origin TEXT NOT NULL REFERENCES job_runs(job_id),
 request_key TEXT NOT NULL, signature TEXT NOT NULL, parent_id TEXT NOT NULL REFERENCES job_runs(job_id),
 body TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(origin,request_key)
);
CREATE TABLE form_deliveries(
 id TEXT PRIMARY KEY, submission_id TEXT NOT NULL REFERENCES form_submissions(id),
 edge_id TEXT NOT NULL REFERENCES card_edges(edge_id), edge_rev INTEGER NOT NULL,
 target_id TEXT NOT NULL REFERENCES task_cards(card_id), card_rev INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','accepted','declined','revoked','blocked')),
 automatic INTEGER NOT NULL, round_no INTEGER, reason TEXT NOT NULL DEFAULT '',
 UNIQUE(submission_id,target_id), UNIQUE(target_id,round_no)
);
CREATE INDEX deliveries_edge ON form_deliveries(edge_id,state);
CREATE INDEX deliveries_parent ON form_submissions(parent_id);
CREATE TABLE card_leases(
 card_id TEXT PRIMARY KEY REFERENCES task_cards(card_id), job_id TEXT UNIQUE NOT NULL REFERENCES job_runs(job_id)
);
CREATE TABLE form_retries(
 request_key TEXT PRIMARY KEY, previous_id TEXT NOT NULL UNIQUE REFERENCES job_runs(job_id),
 job_id TEXT NOT NULL UNIQUE REFERENCES job_runs(job_id)
);
CREATE TABLE form_outbox(
 job_id TEXT NOT NULL REFERENCES job_runs(job_id),edge_id TEXT NOT NULL REFERENCES card_edges(edge_id),
 revision INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'ready', PRIMARY KEY(job_id,edge_id)
);
CREATE INDEX unsent_forms ON form_outbox(state) WHERE state='ready';
`;
type Card = {
  card_id: string;
  bot_id: string;
  label: string;
  instruction: string;
  revision: number;
};
type Edge = {
  edge_id: string;
  source_id: string;
  target_id: string;
  revision: number;
  mode: string;
  enabled: number;
  source_gen: number;
  target_gen: number;
  auto_submit: number;
};
type Delivery = {
  request_key: string;
  id: string;
  parent_id: string;
  origin: string;
  body: string;
  edge_id: string;
  edge_rev: number;
  target_id: string;
  card_rev: number;
  state: string;
  automatic: number;
  round_no: number | null;
};
const byDelivery =
  "SELECT d.*,x.request_key,x.parent_id,x.origin,x.body FROM form_deliveries d JOIN form_submissions x ON x.id=d.submission_id";
function card(s: BotStore, id: string) {
  const c = s.get<Card>("SELECT * FROM task_cards WHERE card_id=?", id);
  need(c, invalid);
  return c;
}
function edge(s: BotStore, id: string) {
  const r = s.get<Edge>("SELECT * FROM card_edges WHERE edge_id=?", id);
  need(r, invalid);
  return r;
}
export type Setup = {
  sourceId: string;
  targetId?: string | undefined;
  botId?: string | undefined;
  label?: string | undefined;
  instruction?: string | undefined;
  edgeId?: string | undefined;
  revision?: number | undefined;
  mode: "auto" | "manual" | "remove";
  autoSubmit: boolean;
  expectedImpact?: string | undefined;
  upgradeReference?: boolean | undefined;
  sourceJobId?: string | undefined;
  targetJobId?: string | undefined;
};
function validatePair(s: BotStore, src: Card, dst: Card) {
  const from = botFor(s, src.bot_id),
    to = botFor(s, dst.bot_id);
  // Only offerStep can create project routes. Empty receiver cards have
  // no job attempt yet, so also check their reserved destination.
  for (const cardId of [src.card_id, dst.card_id])
    need(
      !s.get(
        `SELECT 1 FROM project_steps WHERE job=?
        UNION ALL SELECT 1 FROM card_attempts a JOIN project_steps p ON p.job=a.job_id WHERE a.card_id=?
        UNION ALL SELECT 1 FROM card_edges c JOIN project_steps p ON p.edge=c.edge_id WHERE c.target_id=? LIMIT 1`,
        cardId,
        cardId,
        cardId,
      ),
      stale,
    );
  need(!isTrialRef(s, src.card_id) && !isTrialRef(s, dst.card_id), invalid);
  need(supportedBot(s, from) && supportedBot(s, to), invalid);
  need(from.bot_id !== to.bot_id && from.status === "active" && to.status === "active", stale);
}
export function preflightTrigger(s: BotStore, sourceId: string, targetId: string) {
  validatePair(s, card(s, sourceId), card(s, targetId));
  need(canTrigger(s, sourceId, targetId), invalid);
}
// Start with the selected edge. A global walk of every live job on each edit
// also holds the SQLite writer while visiting entirely unrelated work.
const revocationRoots = `
  WITH RECURSIVE descendants(root,id) AS (
    SELECT a.job_id,a.job_id FROM form_deliveries d
    JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
    WHERE d.edge_id=?
    UNION SELECT p.root,j.job_id FROM descendants p JOIN job_runs j ON j.parent_job_id=p.id
  )
  SELECT DISTINCT p.root job_id FROM descendants p JOIN job_runs j ON j.job_id=p.id
  WHERE j.status IN ('queued','running','needs_approval','blocked')
    OR EXISTS (SELECT 1 FROM form_outbox o WHERE o.job_id=p.id AND o.state='ready')
    OR EXISTS (SELECT 1 FROM form_submissions f JOIN form_deliveries d ON d.submission_id=f.id
               WHERE f.parent_id=p.id AND d.state='pending')`;
function revokes(old: Edge, p: Setup, from: number, to: number) {
  return (
    p.mode === "remove" ||
    old.auto_submit !== Number(p.autoSubmit) ||
    from !== old.source_gen ||
    to !== old.target_gen
  );
}
type ImpactRow = { kind: string; id: string; bot: string; state: string; stamp: string };
export function previewTriggerChange(s: BotStore, p: Setup, old = edge(s, p.edgeId ?? "")) {
  const src = card(s, p.sourceId);
  if (old)
    need(
      old.enabled &&
        old.source_id === src.card_id &&
        old.revision === p.revision &&
        old.target_id === p.targetId,
      stale,
    );
  // Project edges are governed by project cancellation and revocation.
  if (old) need(!s.get("SELECT 1 FROM project_steps WHERE edge=? LIMIT 1", old.edge_id), invalid);

  const dst = card(s, old.target_id);
  const from = botFor(s, src.bot_id),
    to = botFor(s, dst.bot_id);
  const changed = revokes(old, p, from.auth_generation, to.auth_generation);
  const rows = changed
    ? s.all<ImpactRow>(
        `
    WITH RECURSIVE branch(id) AS (
      SELECT job_id FROM (${revocationRoots})
      UNION SELECT j.job_id FROM job_runs j JOIN branch b ON j.parent_job_id=b.id
        JOIN job_runs parent ON parent.job_id=b.id AND j.depth=parent.depth+1 LIMIT 4097
    ), live AS (
      SELECT j.job_id id,j.bot_id bot,j.status state FROM branch b JOIN job_runs j ON j.job_id=b.id
    )
    SELECT 'job' kind,id,bot,state,'' stamp FROM live
    UNION ALL SELECT 'ticket',t.ticket_id,l.bot,t.status,l.id FROM approval_tickets t JOIN live l ON t.job_id=l.id
      WHERE t.status='pending'
    UNION ALL SELECT 'action',a.action_id,l.bot,a.status,a.action_kind FROM action_executions a JOIN live l ON a.job_id=l.id
      WHERE a.status IN ('pending_exec','executing')
    UNION ALL SELECT CASE WHEN d.edge_id=? THEN 'pending' ELSE 'derived' END,d.id,c.bot_id,d.state,d.edge_id||':'||d.edge_rev
      FROM form_deliveries d JOIN form_submissions f ON d.submission_id=f.id JOIN task_cards c ON c.card_id=d.target_id
      WHERE d.state='pending' AND (d.edge_id=? OR f.parent_id IN (SELECT id FROM branch))
    UNION ALL SELECT 'output',o.job_id,j.bot_id,o.state,o.edge_id||':'||o.revision FROM form_outbox o
      JOIN job_runs j ON j.job_id=o.job_id WHERE o.state='ready' AND (o.edge_id=? OR o.job_id IN (SELECT id FROM branch))
    ORDER BY 1,2,5 LIMIT 4097`,
        old.edge_id,
        old.edge_id,
        old.edge_id,
        old.edge_id,
      )
    : [];
  need(rows.length <= 4096, invalid);
  const count = (kind: string) => rows.filter((r) => r.kind === kind).length;
  const jobs = rows.filter(
    (r) => r.kind === "job" && ["queued", "running", "blocked", "needs_approval"].includes(r.state),
  ).length;
  const digest = hash(
    JSON.stringify([
      old.edge_id,
      old.revision,
      src.card_id,
      dst.card_id,
      from.auth_generation,
      to.auth_generation,
      src.revision,
      dst.revision,
      p.mode,
      p.autoSubmit,
      rows,
    ]),
  );
  return {
    digest,
    jobs,
    pending: count("pending") + count("derived"),
    tickets: count("ticket"),
    actions: count("action"),
    unknown: rows.filter(
      (r) => r.kind === "action" && r.state === "executing" && r.stamp !== "harness.probe",
    ).length,
    outputs: count("output"),
    derived: count("derived"),
    botIds: [...new Set(rows.map((r) => r.bot))],
  };
}
function revoke(e: BotEngine, r: Edge) {
  const { s } = e;
  const owner = s.get<{ root: string }>(
    "SELECT root FROM project_steps WHERE edge=? LIMIT 1",
    r.edge_id,
  );
  if (owner) e.coordinator.stop(owner.root, "failed");
  s.run("UPDATE form_outbox SET state='blocked' WHERE edge_id=? AND state='ready'", r.edge_id);
  s.run(
    "UPDATE form_deliveries SET state='revoked' WHERE edge_id=? AND state='pending'",
    r.edge_id,
  );
  for (const row of s.all<{ job_id: string }>(revocationRoots, r.edge_id)) {
    const j = jobFor(s, row.job_id);
    if (["queued", "running", "needs_approval", "blocked"].includes(j.status))
      e.stop(j.job_id, e.clock());
    else e.stopDescendants(j.job_id, e.clock());
  }
}
export function configureTrigger(e: BotEngine, p: Setup) {
  const { s } = e;
  return s.tx(() => {
    const src = card(s, p.sourceId),
      from = botFor(s, src.bot_id);
    const old = p.edgeId ? edge(s, p.edgeId) : undefined;
    if (old) {
      const impact = previewTriggerChange(s, p, old);
      if (
        impact.jobs ||
        impact.pending ||
        impact.outputs ||
        impact.tickets ||
        impact.actions ||
        p.expectedImpact !== undefined
      )
        need(p.expectedImpact === impact.digest, stale);
    } else need(p.expectedImpact === undefined, invalid);
    if (p.mode === "remove") {
      need(old, invalid);
      s.run("UPDATE card_edges SET enabled=0,revision=revision+1 WHERE edge_id=?", old.edge_id);
      revoke(e, old);
      s.event("workbench", old.edge_id, "removed", e.clock());
      return old.edge_id;
    }
    need(p.mode === "auto" || p.mode === "manual", invalid);
    if (p.targetId === undefined) {
      const dstBot = botFor(s, p.botId ?? "");
      need(supportedBot(s, dstBot), invalid);
      need(dstBot.status === "active", stale);
    }
    const id =
      p.targetId ??
      createReceiver(
        s,
        p.botId ?? "",
        text(p.label ?? "", 120),
        p.instruction ? text(p.instruction, 512, true) : "",
      );
    const dst = card(s, id),
      to = botFor(s, dst.bot_id);
    validatePair(s, src, dst);
    if (p.upgradeReference && !old) {
      // Legacy callers can only address a pair where job IDs equal the anchors.
      const up = p.sourceJobId ?? src.card_id,
        down = p.targetJobId ?? id;
      need((p.sourceJobId === undefined) === (p.targetJobId === undefined), invalid);
      need(sourceCard(s, up) === src.card_id && sourceCard(s, down) === id, stale);
      need(
        s.run("DELETE FROM task_links WHERE upstream=? AND downstream=?", up, down) === 1,
        stale,
      );
    }
    need(canTrigger(s, src.card_id, id, old?.edge_id), invalid);
    const key = old?.edge_id ?? uuid();
    if (old) {
      const changed = revokes(old, p, from.auth_generation, to.auth_generation);
      if (changed) revoke(e, old);
      s.run(
        "UPDATE card_edges SET mode=?,auto_submit=?,source_gen=?,target_gen=?,revision=revision+1 WHERE edge_id=?",
        p.mode,
        +p.autoSubmit,
        from.auth_generation,
        to.auth_generation,
        key,
      );
      if (!changed)
        s.run(
          "UPDATE form_deliveries SET edge_rev=edge_rev+1 WHERE edge_id=? AND edge_rev=? AND state IN ('pending','accepted')",
          key,
          old.revision,
        );
    } else {
      s.run(
        "INSERT INTO card_edges(edge_id,source_id,target_id,mode,enabled,revision,auto_submit,source_gen,target_gen) VALUES(?,?,?,?,1,1,?,?,?)",
        key,
        src.card_id,
        id,
        p.mode,
        +p.autoSubmit,
        from.auth_generation,
        to.auth_generation,
      );
    }
    s.event("workbench", key, "connected", e.clock());
    return key;
  });
}
export function revokeBotDeliveries(e: BotEngine, botId: string) {
  const { s } = e;
  for (const r of s.all<Edge>(
    `SELECT DISTINCT r.* FROM card_edges r JOIN task_cards c
      ON c.card_id IN (r.source_id,r.target_id) WHERE c.bot_id=? AND r.enabled=1`,
    botId,
  )) {
    revoke(e, r);
    s.run("UPDATE card_edges SET revision=revision+1 WHERE edge_id=?", r.edge_id);
  }
}
function sourceCard(s: BotStore, id: string) {
  return (
    s.get<{ card_id: string }>("SELECT card_id FROM card_attempts WHERE job_id=?", id)?.card_id ??
    id
  );
}
function edgeCheck(e: BotEngine, parent: Job, r: Edge): "ok" | "paused" | "invalid" | "stale" {
  const { s } = e;
  if (isTrialJob(parent) || isTrialRef(s, r.source_id) || isTrialRef(s, r.target_id))
    return "invalid";
  const from = botFor(s, parent.bot_id),
    srcCard = card(s, r.source_id),
    dstCard = card(s, r.target_id),
    to = botFor(s, dstCard.bot_id);
  if (!supportedBot(s, from) || !supportedBot(s, to)) return "invalid";
  if (
    !r.enabled ||
    from.status !== "active" ||
    from.bot_id !== srcCard.bot_id ||
    from.auth_generation !== r.source_gen ||
    to.auth_generation !== r.target_gen ||
    parent.status !== "completed" ||
    !authorized(s, parent, e.provider) ||
    !liveDelivery(s, parent)
  )
    return "stale";
  if (to.status === "paused") return "paused";
  if (to.status !== "active") return "stale";
  return "ok";
}
function allowed(e: BotEngine, parent: Job, r: Edge) {
  return edgeCheck(e, parent, r) === "ok";
}
function accept(
  e: BotEngine,
  d: Delivery,
  prepared?: ReturnType<typeof sourceBinding>,
  retry?: { attempt: number; previous: string; key: string },
) {
  const { s } = e,
    now = e.clock();
  const r = edge(s, d.edge_id),
    dst = card(s, d.target_id),
    parent = jobFor(s, d.parent_id),
    root = jobFor(s, parent.root_job_id);
  const to = botFor(s, dst.bot_id);
  const step = s.get<Step>("SELECT * FROM project_steps WHERE delivery=?", d.id);
  if (JSON.parse(parent.scope_json).project || step) {
    need(
      step &&
        step.root === parent.job_id &&
        !step.job &&
        !retry &&
        step.edge === r.edge_id &&
        step.bot === to.bot_id,
      stale,
    );
    const run = project(s, step.root);
    need(
      run.round === step.round && run.state === (step.role === "V" ? "reviewing" : "working"),
      stale,
    );
    projectReady(s, run, e.provider);
  }
  need(retry ? d.state === "accepted" : d.state === "pending", stale);
  function refuse(reason: string) {
    need(!retry && !step, stale);
    s.run(
      "UPDATE form_deliveries SET state='blocked',reason=? WHERE id=? AND state='pending'",
      reason,
      d.id,
    );
    return d.id;
  }
  if (r.revision !== d.edge_rev || dst.revision !== d.card_rev || !allowed(e, parent, r))
    return refuse("授权已变化");
  const ancestors = parent.depth === 0 ? [parent.bot_id] : [root.bot_id, parent.bot_id];
  const count = usedBudget(s, root.job_id);
  const plan =
    parent.depth < 2 &&
    planHandoff({
      caller: delegable(tier(s, parent)),
      target: delegable(to.autonomy_tier),
      ancestors,
      targetId: to.bot_id,
      count,
      limit: JSON.parse(botFor(s, root.bot_id).budget_json).fanout,
    });
  if (!plan) return refuse("委派循环、层级或根任务额度受限");
  const binding = readEvidence(s, d.id, d.body);
  if (binding?.replyHash && hash(jobFor(s, d.origin).summary_md ?? "") !== binding.replyHash)
    return refuse("交付内容已变化");
  if (
    (binding?.selection || binding?.verificationOf) &&
    (plan.effective === "L0_READONLY" || to.role !== "worker")
  )
    return refuse("需由有隔离文件权限的 Worker 接收");
  const reproduction = binding?.verificationOf
    ? verifiedTree(e, parent, binding.verificationOf)
    : undefined;
  if (reproduction) need(binding?.digest === reproduction.binding.digest, stale);
  if (binding?.selection)
    need(
      prepared &&
        JSON.stringify(prepared.binding.selection) === JSON.stringify(binding.selection) &&
        prepared.binding.digest === binding.digest,
      stale,
    );
  const prompt = text([dst.instruction, d.body].filter(Boolean).join("\n\n"), 4096, true);
  let round: number | null;
  if (retry) {
    round = d.round_no;
  } else {
    const currentRound = s.get<{ next_round: number }>(
      "SELECT next_round FROM task_cards WHERE card_id=?",
      dst.card_id,
    );
    need(currentRound, invalid);
    const claimed = s.get<{ n: number }>(
      "UPDATE task_cards SET next_round=max(next_round,1)+1 WHERE card_id=? AND next_round=? RETURNING next_round-1 n",
      dst.card_id,
      currentRound.next_round,
    );
    need(claimed, stale);
    round = claimed.n;
  }
  need(round, invalid);
  if (!retry)
    need(
      s.run(
        "UPDATE form_deliveries SET state='accepted',round_no=? WHERE id=? AND state='pending' AND round_no IS NULL",
        round,
        d.id,
      ) === 1,
      stale,
    );
  const attempt = retry?.attempt ?? 1;
  const id = e.enqueue(
    { botId: to.bot_id, prompt, key: "form:" + d.id + ":" + attempt },
    null,
    "handoff",
  );
  const scope = {
    ...(step ? { project: step.role } : {}),
    ...(binding?.selection ? { selection: binding.selection } : {}),
    ...(reproduction ? { ...reproduction.code, verificationOf: binding!.verificationOf } : {}),
    effective: step?.role === "V" ? "L0_READONLY" : plan.effective,
    delivery: d.id,
    ...(d.request_key.startsWith("agent:") ? { singleHop: true } : {}),
    card: dst.card_id,
    roundNo: round,
    attempt,
  };
  s.run(
    "UPDATE job_runs SET parent_job_id=?,root_job_id=?,depth=?,scope_json=? WHERE job_id=?",
    parent.job_id,
    root.job_id,
    plan.depth,
    JSON.stringify(scope),
    id,
  );
  if (reproduction)
    s.run(
      "UPDATE job_runs SET workspace_mode='git_worktree',git_branch=? WHERE job_id=?",
      "sine/" + id,
      id,
    );
  s.run(
    "INSERT INTO handoff_edges VALUES(?,?,?,?,?,?,?,'dispatched',?,?)",
    uuid(),
    parent.job_id,
    id,
    parent.bot_id,
    to.bot_id,
    JSON.stringify({
      effective: scope.effective,
      delivery: d.id,
      card: dst.card_id,
      roundNo: round,
      attempt,
    }),
    prompt,
    now,
    now,
  );
  bindAttempt(s, dst.card_id, id, round, attempt);
  if (step) {
    need(
      s.run(
        "UPDATE project_steps SET job=?,state='active' WHERE delivery=? AND job IS NULL",
        id,
        d.id,
      ) === 1,
      stale,
    );
    s.run("UPDATE project_runs SET revision=revision+1,updated=? WHERE root=?", now, step.root);
  }
  if (retry) s.run("INSERT INTO form_retries VALUES(?,?,?)", retry.key, retry.previous, id);
  s.event("handoff", id, "dispatched", now);
  s.afterCommit(() => e.begin(id));
  return id;
}
export type Submission = {
  jobId: string;
  key: string;
  targets: readonly { edgeId: string; revision: number }[];
  title: string;
  goal: string;
  checks: string;
  constraints: string;
  selection?: SourceSelection | undefined;
  proofJobId?: string | undefined;
  includeResult: boolean;
  newWork: boolean;
};
export function submitForm(e: BotEngine, p: Submission, automatic = false) {
  const prepared = p.selection ? sourceBinding(p.selection) : undefined;
  return commitForm(e, p, automatic, prepared);
}

export async function submitLive(
  e: BotEngine,
  p: Submission,
  signal: AbortSignal,
  caller?: "agent",
) {
  const prepared = p.selection ? await prepareBinding(p.selection, signal) : undefined;
  need(!signal.aborted && !e.closing, stale);
  return commitForm(e, p, false, prepared, caller);
}

function commitForm(
  e: BotEngine,
  p: Submission,
  automatic: boolean,
  prepared?: ReturnType<typeof sourceBinding>,
  caller?: "agent",
) {
  const { s } = e;
  return s.tx(() => {
    need(
      protocolUUID(p.key) &&
        p.targets.length >= 1 &&
        p.targets.length <= 8 &&
        new Set(p.targets.map((o) => o.edgeId)).size === p.targets.length,
      invalid,
    );
    const src = jobFor(s, p.jobId),
      origin = sourceCard(s, p.jobId),
      bot = botFor(s, src.bot_id);
    const scope = JSON.parse(src.scope_json);
    // Recheck even when flushing a persisted outbox after restart.
    need(!scope.project && !(automatic && scope.singleHop), stale);
    const requestKey = automatic
      ? "receipt:" + p.key
      : caller === "agent"
        ? "agent:" + p.key
        : p.key;
    const targetList = p.targets.map((t) => [t.edgeId, t.revision]);
    const fingerprint = hash(
      JSON.stringify([
        targetList,
        p.title,
        p.goal,
        p.checks,
        p.constraints,
        p.includeResult,
        p.newWork,
        automatic,
        ...(p.selection || p.proofJobId ? [p.selection ?? null, p.proofJobId ?? null] : []),
      ]),
    );
    const old = s.get<{ id: string; signature: string }>(
      "SELECT id,signature FROM form_submissions WHERE origin=? AND request_key=?",
      src.job_id,
      requestKey,
    );
    if (old) {
      need(old.signature === fingerprint, invalid);
      return old.id;
    }
    need(
      supportedBot(s, bot) &&
        bot.status === "active" &&
        authorized(s, src, e.provider) &&
        !isTrialJob(src) &&
        !isTrialRef(s, origin) &&
        liveDelivery(s, src),
      stale,
    );
    const output = s.get<{ verdict: string; summary_md: string }>(
      `SELECT ` + sourceStatusSql + ` AS verdict,j.summary_md FROM job_runs j WHERE j.job_id=?`,
      src.job_id,
    );
    need(output?.verdict === "available", stale);
    const rows = p.targets.map((target) => {
      const r = edge(s, target.edgeId);
      need(r.source_id === origin && r.revision === target.revision, stale);
      if (bot.role === "worker") need(automatic || !!p.proofJobId, invalid);
      if (p.selection || p.proofJobId) {
        const target = botFor(s, card(s, r.target_id).bot_id);
        need(
          !automatic &&
            !p.newWork &&
            target.role === "worker" &&
            target.autonomy_tier !== "L0_READONLY" &&
            tier(s, src) !== "L0_READONLY",
          invalid,
        );
        if (p.proofJobId) need(!p.selection && !p.includeResult && r.mode === "manual", invalid);
        if (p.selection) need(src.depth === 0 && bot.role !== "worker", invalid);
      }
      if (automatic) need(r.auto_submit && !p.newWork && p.includeResult, invalid);
      const verdict = edgeCheck(e, src, r);
      need(verdict !== "invalid", invalid);
      const paused = verdict === "paused";
      if (paused) need(!automatic && p.targets.length > 1, stale);
      else need(verdict === "ok", stale);
      return { r, paused };
    });
    need(!p.newWork || (!automatic && bot.role !== "worker" && src.depth === 0), invalid);
    need(!p.newWork || rows.some((row) => !row.paused), stale);
    const evidence = p.selection
      ? prepared
      : p.proofJobId
        ? verifiedTree(e, src, p.proofJobId)
        : undefined;
    const body = formBody(
      [
        text(p.title, 80),
        text(p.goal, 900, true),
        p.checks && "验收 · " + text(p.checks, 420, true),
        p.constraints && "限制 · " + text(p.constraints, 420, true),
      ],
      p.includeResult ? output.summary_md : "",
      evidence?.material ?? "",
    );
    const now = e.clock(),
      id = uuid();
    let parent = src.job_id;
    if (p.newWork) {
      parent = e.enqueue({ botId: bot.bot_id, prompt: body, key: "submit:" + id });
      s.run(
        "UPDATE job_runs SET scope_json=? WHERE job_id=?",
        JSON.stringify({ formSource: src.job_id, submission: id }),
        parent,
      );
      transition(s, jobFor(s, parent), "running", now);
      transition(s, jobFor(s, parent), "completed", now);
      s.run("DELETE FROM task_order WHERE job_id=?", parent);
      s.run("DELETE FROM task_cards WHERE card_id=?", parent);
    }
    s.run(
      "INSERT INTO form_submissions VALUES(?,?,?,?,?,?,?)",
      id,
      src.job_id,
      requestKey,
      fingerprint,
      parent,
      body,
      now,
    );
    if (evidence || p.includeResult)
      s.run(
        "INSERT INTO form_evidence VALUES(?,?,?)",
        id,
        JSON.stringify({
          ...evidence?.binding,
          ...(p.includeResult ? { replyHash: hash(output.summary_md) } : {}),
        }),
        hash(body),
      );
    for (const { r, paused } of rows) {
      const dst = card(s, r.target_id),
        to = botFor(s, dst.bot_id);
      if (paused) {
        s.run(
          "INSERT INTO form_deliveries(id,submission_id,edge_id,edge_rev,target_id,card_rev,state,automatic,reason) VALUES(?,?,?,?,?,?,'blocked',0,?)",
          uuid(),
          id,
          r.edge_id,
          r.revision,
          dst.card_id,
          dst.revision,
          "授权已变化",
        );
        continue;
      }
      const draftHold = isUnusedManualDraft(s, dst.card_id);
      const auto = !draftHold && r.mode === "auto" && !!to.auto_trigger_enabled;
      const did = uuid();
      const reason = draftHold
        ? "手动草稿待启动"
        : r.mode === "auto" && !auto
          ? "自动接收已关闭"
          : "";
      s.run(
        "INSERT INTO form_deliveries(id,submission_id,edge_id,edge_rev,target_id,card_rev,state,automatic,reason) VALUES(?,?,?,?,?,?,'pending',?,?)",
        did,
        id,
        r.edge_id,
        r.revision,
        dst.card_id,
        dst.revision,
        +auto,
        reason,
      );
      if (auto) accept(e, s.get<Delivery>(byDelivery + " WHERE d.id=?", did)!, prepared);
    }
    s.event("workbench", id, "submitted", now);
    return id;
  });
}
function selectionFor(s: BotStore, id: string) {
  const d = s.get<Delivery>(byDelivery + " WHERE d.id=?", id);
  return d && readEvidence(s, id, d.body)?.selection;
}
type Resolution = { id: string; accept: boolean };
type Retry = { jobId: string; key: string };
export function resolveForm(e: BotEngine, p: Resolution) {
  const pick = p.accept && selectionFor(e.s, p.id);
  return commitResolution(e, p, pick ? sourceBinding(pick) : undefined);
}
export function retryForm(e: BotEngine, p: Retry) {
  const pick = selectionFor(e.s, JSON.parse(jobFor(e.s, p.jobId).scope_json).delivery ?? "");
  return commitRetry(e, p, pick ? sourceBinding(pick) : undefined);
}
export async function resolveLive(e: BotEngine, p: Resolution | Retry, signal: AbortSignal) {
  const pick =
    "id" in p
      ? p.accept && selectionFor(e.s, p.id)
      : selectionFor(e.s, JSON.parse(jobFor(e.s, p.jobId).scope_json).delivery ?? "");
  const prepared = pick ? await prepareBinding(pick, signal) : undefined;
  need(!signal.aborted && !e.closing, stale);
  if (!("id" in p)) return commitRetry(e, p, prepared);
  const id = commitResolution(e, p, prepared);
  // Keep blocked deliveries committed. Only the exact decision is a successful replay.
  need(
    e.s.get(
      "SELECT 1 FROM form_deliveries WHERE id=? AND state=?",
      id,
      p.accept ? "accepted" : "declined",
    ),
    stale,
  );
  return id;
}
function commitResolution(
  e: BotEngine,
  p: Resolution,
  prepared?: ReturnType<typeof sourceBinding>,
) {
  const { s } = e;
  return s.tx(() => {
    const d = s.get<Delivery>(byDelivery + " WHERE d.id=?", p.id);
    need(d, invalid);
    if (d.state !== "pending") return d.id;
    if (p.accept) accept(e, d, prepared);
    else
      need(
        s.run(
          "UPDATE form_deliveries SET state='declined' WHERE id=? AND state='pending'",
          p.id,
        ) === 1,
        stale,
      );
    if (!p.accept && JSON.parse(jobFor(s, d.parent_id).scope_json).project)
      s.afterCommit(() => e.coordinator.wake(d.parent_id));
    s.event("workbench", d.id, "resolved", e.clock());
    return d.id;
  });
}
function commitRetry(e: BotEngine, p: Retry, prepared?: ReturnType<typeof sourceBinding>) {
  const { s } = e;
  return s.tx(() => {
    need(protocolUUID(p.key), invalid);
    const old = s.get<{ job_id: string; previous_id: string }>(
      "SELECT * FROM form_retries WHERE request_key=?",
      p.key,
    );
    if (old) {
      need(old.previous_id === p.jobId, invalid);
      return old.job_id;
    }
    const j = jobFor(s, p.jobId),
      scope = JSON.parse(j.scope_json);
    need(
      ["failed", "cancelled", "expired"].includes(j.status) &&
        scope.delivery &&
        !actionsFor(s, j.job_id).some((a) =>
          ["outcome_unknown", "confirmed_success", "executing"].includes(a.status),
        ),
      invalid,
    );
    const d = s.get<Delivery>(byDelivery + " WHERE d.id=?", scope.delivery);
    need(
      d &&
        !s.get(
          "SELECT 1 FROM card_attempts WHERE card_id=? AND round_no=? AND attempt_no>?",
          d.target_id,
          d.round_no,
          scope.attempt,
        ),
      stale,
    );
    need(liveDelivery(s, j), stale);
    return accept(e, d, prepared, { previous: j.job_id, key: p.key, attempt: scope.attempt + 1 });
  });
}

type Route = {
  projectId?: string;
  sourceJobId?: string;
  targetJobId?: string;
  id: string;
  sourceId: string;
  targetId: string;
  sourceBot: string;
  targetBot: string;
  sourceShort: string;
  targetShort: string;
  mode: string;
  autoSubmit: number;
  revision: number;
  status: string;
  pending: number;
};
type CachedRoute = { rowid: number; row: Route };
type RouteBaseRow = Omit<Route, "status"> & { _rowid: number };
type RouteCache = {
  db: NodeSqlite.DatabaseSync;
  installedInTx: boolean;
  valid: boolean;
  appliedToken: number;
  dataVersion: number;
  byId: Map<string, CachedRoute>;
  ordered: Route[];
  metaCheckStmt: NodeSqlite.StatementSync;
  metaReadStmt: NodeSqlite.StatementSync;
  metaWriteStmt: NodeSqlite.StatementSync;
  dirtyDrainStmt: NodeSqlite.StatementSync;
  dataVersionStmt: NodeSqlite.StatementSync;
  activeProbeStmt: NodeSqlite.StatementSync;
  activeAllStmt: NodeSqlite.StatementSync;
  activeEdgeStmt: NodeSqlite.StatementSync;
  latestTargetStmt: NodeSqlite.StatementSync;
  latestEdgeStmt: NodeSqlite.StatementSync;
  baseAllStmt: NodeSqlite.StatementSync;
  baseBatchStmt: NodeSqlite.StatementSync;
};

const routeCaches = new WeakMap<BotStore, RouteCache>();
let routeTokenSeq = 1;
const ROUTE_ACTIVE_PRIORITY: Record<string, number> = {
  running: 0,
  needs_verification: 1,
  needs_approval: 2,
  queued: 3,
};
const ROUTE_TEMP_SCHEMA = `
CREATE TEMP TABLE IF NOT EXISTS __sine_route_dirty (
  edge_id TEXT PRIMARY KEY
);
CREATE TEMP TABLE IF NOT EXISTS __sine_route_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  applied_token INTEGER NOT NULL
);
INSERT OR IGNORE INTO __sine_route_meta(id, applied_token) VALUES (1, 0);
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ce_ins AFTER INSERT ON card_edges
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (NEW.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ce_del AFTER DELETE ON card_edges
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (OLD.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ce_upd AFTER UPDATE ON card_edges
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (OLD.edge_id);
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (NEW.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_tc_pk AFTER UPDATE OF card_id ON task_cards
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES ('*');
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_tc_upd AFTER UPDATE OF bot_id, short_id ON task_cards
WHEN NEW.bot_id IS NOT OLD.bot_id OR NEW.short_id IS NOT OLD.short_id
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM card_edges WHERE source_id = NEW.card_id OR target_id = NEW.card_id;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_tc_del BEFORE DELETE ON task_cards
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM card_edges WHERE source_id = OLD.card_id OR target_id = OLD.card_id;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_bt_del BEFORE DELETE ON bots
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES ('*');
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_bt_pk AFTER UPDATE OF bot_id ON bots
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES ('*');
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_fd_ins AFTER INSERT ON form_deliveries
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (NEW.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_fd_del AFTER DELETE ON form_deliveries
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (OLD.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_fd_upd AFTER UPDATE OF edge_id, target_id, round_no, state ON form_deliveries
WHEN NEW.edge_id IS NOT OLD.edge_id OR NEW.target_id IS NOT OLD.target_id
  OR NEW.round_no IS NOT OLD.round_no OR NEW.state IS NOT OLD.state
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (OLD.edge_id);
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (NEW.edge_id);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ca_ins AFTER INSERT ON card_attempts
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM form_deliveries WHERE target_id = NEW.card_id AND round_no = NEW.round_no;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ca_del AFTER DELETE ON card_attempts
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM form_deliveries WHERE target_id = OLD.card_id AND round_no = OLD.round_no;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ca_upd AFTER UPDATE OF job_id, card_id, round_no, attempt_no ON card_attempts
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM form_deliveries WHERE target_id = OLD.card_id AND round_no = OLD.round_no;
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT edge_id FROM form_deliveries WHERE target_id = NEW.card_id AND round_no = NEW.round_no;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_jr_status AFTER UPDATE OF status ON job_runs
WHEN NEW.status IS NOT OLD.status
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT d.edge_id FROM card_attempts a
  JOIN form_deliveries d ON d.target_id = a.card_id AND d.round_no = a.round_no
  WHERE a.job_id = NEW.job_id;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_jr_pk AFTER UPDATE OF job_id ON job_runs
WHEN NEW.job_id IS NOT OLD.job_id
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT d.edge_id FROM card_attempts a
  JOIN form_deliveries d ON d.target_id = a.card_id AND d.round_no = a.round_no
  WHERE a.job_id = OLD.job_id OR a.job_id = NEW.job_id;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_jr_del BEFORE DELETE ON job_runs
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT d.edge_id FROM card_attempts a
  JOIN form_deliveries d ON d.target_id = a.card_id AND d.round_no = a.round_no
  WHERE a.job_id = OLD.job_id;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ps_ins AFTER INSERT ON project_steps
WHEN NEW.edge IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (NEW.edge);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ps_del AFTER DELETE ON project_steps
WHEN OLD.edge IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) VALUES (OLD.edge);
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_ps_upd AFTER UPDATE OF root, edge ON project_steps
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) SELECT OLD.edge WHERE OLD.edge IS NOT NULL;
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id) SELECT NEW.edge WHERE NEW.edge IS NOT NULL;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_pr_ins AFTER INSERT ON project_runs
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT ps.edge FROM project_steps ps WHERE ps.root = NEW.root AND ps.edge IS NOT NULL;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_pr_del AFTER DELETE ON project_runs
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT ps.edge FROM project_steps ps WHERE ps.root = OLD.root AND ps.edge IS NOT NULL;
END;
CREATE TEMP TRIGGER IF NOT EXISTS __sine_rt_pr_upd AFTER UPDATE OF root, state ON project_runs
WHEN NEW.state IS NOT OLD.state OR NEW.root IS NOT OLD.root
BEGIN
  INSERT OR IGNORE INTO __sine_route_dirty(edge_id)
  SELECT ps.edge FROM project_steps ps
  WHERE (ps.root = OLD.root OR ps.root = NEW.root) AND ps.edge IS NOT NULL;
END;
`;

const routeBaseFrom = `SELECT r.rowid AS _rowid,r.edge_id id,source_id sourceId,target_id targetId,src.bot_id sourceBot,dst.bot_id targetBot,
 src.short_id sourceShort,dst.short_id targetShort,r.mode,r.auto_submit autoSubmit,r.revision,
 coalesce((SELECT root FROM project_steps ps WHERE ps.edge=r.edge_id LIMIT 1),'') projectId,
 (SELECT count(*) FROM form_deliveries WHERE edge_id=r.edge_id AND state='pending') pending
 FROM card_edges r JOIN task_cards src ON src.card_id=r.source_id JOIN task_cards dst ON dst.card_id=r.target_id
 WHERE r.enabled=1 AND NOT EXISTS (
 SELECT 1 FROM project_steps ps JOIN project_runs pr ON pr.root=ps.root
 WHERE ps.edge=r.edge_id AND pr.state IN ('failed','completed','cancelled'))`;

function installRouteCache(s: BotStore): RouteCache {
  const db = s.db;
  const installedInTx = db.isTransaction;
  db.exec(ROUTE_TEMP_SCHEMA);
  const cache: RouteCache = {
    db,
    installedInTx,
    valid: false,
    appliedToken: -1,
    dataVersion: -1,
    byId: new Map(),
    ordered: [],
    metaCheckStmt: db.prepare(
      "SELECT 1 FROM temp.sqlite_master WHERE type='table' AND name='__sine_route_meta'",
    ),
    metaReadStmt: db.prepare("SELECT applied_token FROM temp.__sine_route_meta WHERE id=1"),
    metaWriteStmt: db.prepare("UPDATE temp.__sine_route_meta SET applied_token=? WHERE id=1"),
    dirtyDrainStmt: db.prepare("DELETE FROM temp.__sine_route_dirty RETURNING edge_id"),
    dataVersionStmt: db.prepare("PRAGMA data_version"),
    activeProbeStmt: db.prepare(
      "SELECT count(*) n FROM (SELECT 1 FROM job_runs WHERE status IN ('running','needs_verification','needs_approval','queued') LIMIT 65)",
    ),
    activeAllStmt: db.prepare(
      `SELECT d.edge_id edgeId,j.status status
       FROM job_runs j
       CROSS JOIN card_attempts a ON a.job_id=j.job_id
       CROSS JOIN form_deliveries d ON d.target_id=a.card_id AND d.round_no=a.round_no
       WHERE j.status IN ('running','needs_verification','needs_approval','queued')`,
    ),
    activeEdgeStmt: db.prepare(
      `SELECT CASE j.status WHEN 'running' THEN 0 WHEN 'needs_verification' THEN 1 WHEN 'needs_approval' THEN 2 WHEN 'queued' THEN 3 END prio,j.status status
       FROM form_deliveries d
       JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
       JOIN job_runs j ON j.job_id=a.job_id
       WHERE d.edge_id=? AND j.status IN ('running','needs_verification','needs_approval','queued')
       ORDER BY prio LIMIT 1`,
    ),
    latestTargetStmt: db.prepare(
      `SELECT d.edge_id edgeId,j.status status
       FROM card_attempts a
       JOIN form_deliveries d ON d.target_id=a.card_id AND d.round_no=a.round_no
       JOIN job_runs j ON j.job_id=a.job_id
       WHERE a.card_id=?
       ORDER BY a.round_no DESC,a.attempt_no DESC LIMIT 1`,
    ),
    latestEdgeStmt: db.prepare(
      `SELECT j.status status
       FROM form_deliveries d
       JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
       JOIN job_runs j ON j.job_id=a.job_id
       WHERE d.edge_id=?
       ORDER BY d.round_no DESC,a.attempt_no DESC LIMIT 1`,
    ),
    baseAllStmt: db.prepare(routeBaseFrom + " ORDER BY r.rowid"),
    baseBatchStmt: db.prepare(
      routeBaseFrom + " AND r.edge_id IN (SELECT value FROM json_each(?)) ORDER BY r.rowid",
    ),
  };
  routeCaches.set(s, cache);
  return cache;
}

function ensureRouteCache(s: BotStore): RouteCache {
  const cache = routeCaches.get(s);
  if (!cache || cache.db !== s.db) return installRouteCache(s);
  if (cache.installedInTx) {
    if (!cache.metaCheckStmt.get()) return installRouteCache(s);
    if (!s.db.isTransaction) cache.installedInTx = false;
  }
  return cache;
}

function buildActiveMap(cache: RouteCache): Map<string, { prio: number; status: string }> {
  const active = new Map<string, { prio: number; status: string }>();
  for (const row of cache.activeAllStmt.all() as { edgeId: string; status: string }[]) {
    const prio = ROUTE_ACTIVE_PRIORITY[row.status];
    if (prio === undefined) continue;
    const prev = active.get(row.edgeId);
    if (!prev || prio < prev.prio) active.set(row.edgeId, { prio, status: row.status });
  }
  return active;
}

function resolveRouteStatus(
  cache: RouteCache,
  base: RouteBaseRow,
  activeMap: Map<string, { prio: number; status: string }> | null,
  latestByTarget: Map<string, { edgeId: string; status: string } | null>,
): string {
  const active = activeMap
    ? activeMap.get(base.id)
    : (cache.activeEdgeStmt.get(base.id) as { prio: number; status: string } | undefined);
  if (active && active.prio <= 2) return active.status;
  if (base.pending) return "pending";
  if (active && active.prio === 3) return active.status;
  let latest = latestByTarget.get(base.targetId);
  if (latest === undefined) {
    latest =
      (cache.latestTargetStmt.get(base.targetId) as
        | { edgeId: string; status: string }
        | undefined) ?? null;
    latestByTarget.set(base.targetId, latest);
  }
  if (latest && latest.edgeId === base.id) return latest.status;
  const fallback = cache.latestEdgeStmt.get(base.id) as { status: string } | undefined;
  return fallback?.status ?? "idle";
}

export function referenceViews(s: BotStore) {
  return s.all<Route>(`SELECT 'ref-'||l.upstream||'-'||l.downstream id,
    l.upstream sourceJobId,l.downstream targetJobId,
    src.card_id sourceId,dst.card_id targetId,src.bot_id sourceBot,dst.bot_id targetBot,
    src.short_id||' · '||a.round_no||'.'||a.attempt_no sourceShort,
    dst.short_id||' · '||b.round_no||'.'||b.attempt_no targetShort,'reference' mode,0 autoSubmit,
    0 revision,'idle' status,0 pending
    FROM task_links l JOIN card_attempts a ON a.job_id=l.upstream JOIN card_attempts b ON b.job_id=l.downstream
    JOIN task_cards src ON src.card_id=a.card_id JOIN task_cards dst ON dst.card_id=b.card_id
    WHERE src.card_id!=dst.card_id`);
}
export function routeViews(s: BotStore) {
  if (!s.db.isOpen) return [];
  const cache = ensureRouteCache(s);
  const dv = Number(
    (cache.dataVersionStmt.get() as { data_version?: number } | undefined)?.data_version ?? -1,
  );
  const metaToken = Number(
    (cache.metaReadStmt.get() as { applied_token?: number } | undefined)?.applied_token ?? -1,
  );
  const dirtyRows = cache.dirtyDrainStmt.all() as { edge_id: string }[];
  const needsFull =
    !cache.valid ||
    dv !== cache.dataVersion ||
    metaToken !== cache.appliedToken ||
    dirtyRows.some((r) => r.edge_id === "*") ||
    dirtyRows.length > 64 ||
    (cache.byId.size > 0 && dirtyRows.length * 2 >= cache.byId.size);

  if (needsFull) {
    const activeMap = buildActiveMap(cache);
    const latestByTarget = new Map<string, { edgeId: string; status: string } | null>();
    const byId = new Map<string, CachedRoute>();
    const ordered: Route[] = [];
    for (const base of cache.baseAllStmt.all() as RouteBaseRow[]) {
      const { _rowid, ...fields } = base;
      const row: Route = {
        ...fields,
        status: resolveRouteStatus(cache, base, activeMap, latestByTarget),
      };
      byId.set(row.id, { rowid: _rowid, row });
      ordered.push(row);
    }
    const token = routeTokenSeq++;
    cache.metaWriteStmt.run(token);
    cache.appliedToken = token;
    cache.dataVersion = dv;
    cache.byId = byId;
    cache.ordered = ordered;
    cache.valid = true;
  } else if (dirtyRows.length > 0) {
    const dirtyIds = dirtyRows.map((r) => r.edge_id);
    const probe = cache.activeProbeStmt.get() as { n: number } | undefined;
    const activeMap = probe && probe.n <= 64 ? buildActiveMap(cache) : null;
    const latestByTarget = new Map<string, { edgeId: string; status: string } | null>();
    let orderChanged = false;
    const seen = new Set<string>();
    for (const base of cache.baseBatchStmt.all(JSON.stringify(dirtyIds)) as RouteBaseRow[]) {
      const { _rowid, ...fields } = base;
      const row: Route = {
        ...fields,
        status: resolveRouteStatus(cache, base, activeMap, latestByTarget),
      };
      const prev = cache.byId.get(row.id);
      if (!prev || prev.rowid !== _rowid) orderChanged = true;
      cache.byId.set(row.id, { rowid: _rowid, row });
      seen.add(row.id);
    }
    for (const id of dirtyIds) {
      if (!seen.has(id) && cache.byId.delete(id)) orderChanged = true;
    }
    if (orderChanged) {
      cache.ordered = [...cache.byId.values()]
        .sort((a, b) => a.rowid - b.rowid)
        .map((entry) => entry.row);
    } else {
      cache.ordered = cache.ordered.map((row) => cache.byId.get(row.id)!.row);
    }
    const token = routeTokenSeq++;
    cache.metaWriteStmt.run(token);
    cache.appliedToken = token;
  }

  return cache.ordered.map((row) => ({ ...row }));
}
export type RoundRow = {
  id: string;
  sourceShort: string;
  body: string;
  state: string;
  reason: string;
  roundNo: number;
  jobId: string;
  attempt: number;
  status: string;
  reply: string;
  tickets: string;
  proofJobId?: string;
  proofSummary?: string;
  budget?: string;
  retryable?: boolean;
  canProposePatch?: boolean;
};
export function listRounds(s: BotStore, id: string, offset: number) {
  need(protocolUUID(id) && Number.isSafeInteger(offset) && offset >= 0, invalid);
  const rows = s.all<RoundRow>(
    `SELECT d.id,src.short_id sourceShort,x.body,d.state,d.reason,
 coalesce(d.round_no,0) roundNo,coalesce(a.job_id,'') jobId,coalesce(a.attempt_no,0) attempt,
 coalesce(j.status,'') status,coalesce(j.summary_md,'') reply,
 coalesce((SELECT group_concat(title||' · '||status,char(10)) FROM approval_tickets t WHERE t.job_id=a.job_id),'') tickets
 FROM form_deliveries d JOIN form_submissions x ON x.id=d.submission_id
 JOIN card_edges r ON r.edge_id=d.edge_id JOIN task_cards src ON src.card_id=r.source_id
 LEFT JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 LEFT JOIN job_runs j ON j.job_id=a.job_id WHERE d.target_id=?
 ORDER BY (d.state='pending') DESC,d.rowid DESC,a.attempt_no DESC LIMIT 11 OFFSET ?`,
    id,
    offset,
  );
  // Only the visible page gets proof details. Never send source paths,
  // untrusted tool output, private scope JSON or ticket credentials.
  for (const row of rows.slice(0, 10)) {
    if (!row.jobId) continue;
    const job = jobFor(s, row.jobId);
    const root = jobFor(s, job.root_job_id);
    const used = usedBudget(s, root.job_id);
    const limit = JSON.parse(botFor(s, root.bot_id).budget_json).fanout;
    row.budget =
      "根任务已用 " +
      used +
      "/" +
      limit +
      " · 剩余 " +
      Math.max(0, limit - used) +
      (job.depth >= 2 ? " · 已达层级上限，不能再派单或生成补丁" : "");
    const owner = botFor(s, job.bot_id);
    const activeOwner = supportedBot(s, owner) && owner.status === "active";
    row.canProposePatch =
      activeOwner &&
      !JSON.parse(job.scope_json).project &&
      job.status === "completed" &&
      job.depth < 2 &&
      used < limit &&
      !JSON.parse(job.scope_json).verificationOf &&
      tier(s, job) !== "L0_READONLY" &&
      liveDelivery(s, job);
    row.retryable =
      activeOwner &&
      !JSON.parse(job.scope_json).project &&
      ["failed", "expired", "cancelled"].includes(job.status) &&
      !s.get("SELECT 1 FROM form_retries WHERE previous_id=?", job.job_id) &&
      !actionsFor(s, job.job_id).some((a) =>
        ["outcome_unknown", "confirmed_success", "executing"].includes(a.status),
      ) &&
      liveDelivery(s, job);
    const proof = s.get<{
      id: string;
      state: string;
      receipt: string;
      kind: string;
      tree: string;
      verify: string | null;
    }>(
      `SELECT p.job_id id,p.status state,a.receipt_json receipt,json_extract(p.scope_json,'$.check') kind,
        json_extract(p.scope_json,'$.workerPatch.tree') tree,json_extract(p.scope_json,'$.verificationOf') verify
       FROM job_runs p JOIN action_executions a ON p.job_id=a.job_id
       WHERE ((p.parent_job_id=? AND json_extract(p.scope_json,'$.verificationOf') IS NULL)
         OR (p.job_id=? AND json_extract(p.scope_json,'$.verificationOf') IS NOT NULL)) AND json_extract(p.scope_json,'$.workerPatch') IS NOT NULL
         AND a.action_kind='sandbox.run' AND a.status IN ('confirmed_success','confirmed_failed')
       ORDER BY p.rowid DESC LIMIT 1`,
      job.job_id,
      job.job_id,
    );
    if (proof) {
      row.canProposePatch = false;
      const receipt = JSON.parse(proof.receipt ?? "null");
      if (
        !receipt ||
        !["test", "lint", "build"].includes(proof.kind) ||
        !OID.test(proof.tree) ||
        receipt.tree !== proof.tree
      )
        continue;
      const code = Number.isSafeInteger(receipt.exitCode) ? receipt.exitCode : "未知";
      row.proofSummary =
        (proof.verify ? "独立复验" : "开发检查") +
        " · " +
        proof.kind +
        " · 退出码 " +
        code +
        " · 受检树 " +
        digestLabel(proof.tree) +
        " · 其余未测" +
        (/^[a-f0-9]{64}$/u.test(receipt.outputDigest)
          ? " · 输出摘要 " + digestLabel(receipt.outputDigest)
          : "");
      if (!proof.verify && code === 0 && proof.state === "needs_approval")
        row.proofJobId = proof.id;
    }
  }
  return { rows: rows.slice(0, 10), more: rows.length > 10 };
}

// Capture eligible routes with the successful receipt. Reopening the daemon never
// scans historical answers and cannot apply newly created routes to old jobs.
export function recordOutput(e: BotEngine, id: string, status: string) {
  const { s } = e;
  if (
    JSON.parse(jobFor(s, id).scope_json).project ||
    status !== "completed" ||
    s.get(
      "SELECT 1 FROM action_executions WHERE job_id=? AND json_extract(receipt_json,'$.artifact') IN ('filtered','oversized')",
      id,
    )
  ) {
    s.run(
      "UPDATE form_deliveries SET state='revoked' WHERE state='pending' AND submission_id IN (SELECT id FROM form_submissions WHERE parent_id=?)",
      id,
    );
    return;
  }
  const j = jobFor(s, id);
  const owner = botFor(s, j.bot_id);
  if (
    !supportedBot(s, owner) ||
    owner.status !== "active" ||
    isTrialJob(j) ||
    isTrialRef(s, sourceCard(s, id)) ||
    !liveDelivery(s, j) ||
    JSON.parse(j.scope_json).formSource ||
    JSON.parse(j.scope_json).singleHop ||
    !j.summary_md
  )
    return;
  if (
    s.run(
      `INSERT OR IGNORE INTO form_outbox(job_id,edge_id,revision)
 SELECT ?,edge_id,revision FROM card_edges WHERE source_id=? AND enabled=1 AND auto_submit=1`,
      id,
      sourceCard(s, id),
    )
  ) {
    s.afterCommit(() =>
      queueMicrotask(() => {
        if (!e.closing) flushForms(e);
      }),
    );
  }
}
export function flushForms(e: BotEngine) {
  const { s } = e;
  for (const o of s.all<{ job_id: string; edge_id: string; revision: number }>(
    "SELECT * FROM form_outbox WHERE state='ready' LIMIT 32",
  )) {
    let result = "sent";
    try {
      submitForm(
        e,
        {
          jobId: o.job_id,
          key: o.edge_id,
          targets: [{ edgeId: o.edge_id, revision: o.revision }],
          title: "上游交付",
          goal: "请按接收卡的验收要求处理以下交付物。",
          checks: "",
          constraints: "",
          includeResult: true,
          newWork: false,
        },
        true,
      );
    } catch {
      result = "blocked";
    }
    s.tx(() => {
      s.run(
        "UPDATE form_outbox SET state=? WHERE job_id=? AND edge_id=?",
        result,
        o.job_id,
        o.edge_id,
      );
      s.event("workbench", o.edge_id, result, e.clock());
    });
  }
}
export function takeCard(e: BotEngine, j: Job) {
  const { s } = e,
    scope = JSON.parse(j.scope_json) as Record<string, unknown>;
  if (!Object.hasOwn(scope, "delivery")) {
    if (!scope.workerPatch && !j.parent_job_id) return true;
    if (liveDelivery(s, j)) return true;
    s.tx(() => {
      const cur = jobFor(s, j.job_id);
      if (cur.status === "running" || cur.status === "queued") e.stop(cur.job_id, e.clock());
    });
    return false;
  }
  return s.tx(() => {
    const cur = jobFor(s, j.job_id);
    need(protocolUUID(scope.card) && cur.scope_json === j.scope_json, stale);
    if (!liveDelivery(s, cur) || !authorized(s, cur, e.provider)) {
      if (cur.status === "running" || cur.status === "queued") e.stop(cur.job_id, e.clock());
      return false;
    }
    return (
      s.run(
        `INSERT INTO card_leases(card_id,job_id) VALUES(?,?)
    ON CONFLICT(card_id) DO UPDATE SET job_id=excluded.job_id WHERE job_id=excluded.job_id`,
        scope.card,
        cur.job_id,
      ) === 1
    );
  });
}
export function releaseCard(e: BotEngine, id: string) {
  const { s } = e;
  if (e.closing) return;
  const lease = s.get<{ card_id: string }>(
    "DELETE FROM card_leases WHERE job_id=? RETURNING card_id",
    id,
  );
  if (!lease) return;
  const next = s.get<{ job_id: string }>(
    `SELECT j.job_id FROM job_runs j JOIN card_attempts a USING(job_id)
 WHERE a.card_id=? AND j.status='running' AND j.job_id!=? ORDER BY j.updated_at,j.rowid LIMIT 1`,
    lease.card_id,
    id,
  );
  if (next) e.schedule(next.job_id);
}

// Only called in the coordinator's confirmed, version-checked transaction.
// The same delivery, revision, lease and attempt rules govern manual acceptance.
export function offerStep(
  e: BotEngine,
  r: Run,
  role: string,
  bot: string,
  body: string,
  auto: boolean,
  pick?: ReturnType<typeof sourceBinding>,
) {
  const { s } = e;
  need(s.db.isTransaction, invalid);
  const parent = jobFor(s, r.root),
    target = botFor(s, bot);
  const prior = s.get<Step>(
    "SELECT * FROM project_steps WHERE root=? AND role=? ORDER BY round DESC,attempt DESC LIMIT 1",
    r.root,
    role,
  );
  const route = prior?.edge ?? uuid();
  if (!prior) {
    const dst = createReceiver(s, bot, role === "V" ? "独立评审" : "项目 · " + role, "");
    need(canTrigger(s, r.root, dst), invalid);
    s.run(
      "INSERT INTO card_edges VALUES(?,?,?,?,1,1,0,?,?)",
      route,
      r.root,
      dst,
      auto ? "auto" : "manual",
      parent.auth_generation,
      target.auth_generation,
    );
  }
  const edgeRow = edge(s, route);
  need(allowed(e, parent, edgeRow) && edgeRow.revision === 1, stale);
  const dst = card(s, edgeRow.target_id);
  const submission = uuid(),
    delivery = uuid();
  const armed = auto && edgeRow.mode === "auto" && !!target.auto_trigger_enabled;
  s.run(
    "INSERT INTO form_submissions VALUES(?,?,?,?,?,?,?)",
    submission,
    r.root,
    uuid(),
    hash(body),
    r.root,
    body,
    e.clock(),
  );
  if (pick)
    s.run(
      "INSERT INTO form_evidence VALUES(?,?,?)",
      submission,
      JSON.stringify(pick.binding),
      hash(body),
    );
  s.run(
    "INSERT INTO form_deliveries(id,submission_id,edge_id,edge_rev,target_id,card_rev,state,automatic) VALUES(?,?,?,?,?,?,'pending',?)",
    delivery,
    submission,
    route,
    edgeRow.revision,
    dst.card_id,
    dst.revision,
    +armed,
  );
  s.run(
    "INSERT INTO project_steps(root,round,role,bot,delivery,edge,state,attempt) VALUES(?,?,?,?,?,?,'offered',?)",
    r.root,
    r.round,
    role,
    bot,
    delivery,
    route,
    prior?.round === r.round ? prior.attempt + 1 : 1,
  );
  if (armed) accept(e, s.get<Delivery>(byDelivery + " WHERE d.id=?", delivery)!, pick);
  s.event("workbench", submission, "submitted", e.clock());
}
