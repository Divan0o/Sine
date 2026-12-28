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
import { NodeCrypto } from "./platform.ts";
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
  "SELECT d.*,x.parent_id,x.origin,x.body FROM form_deliveries d JOIN form_submissions x ON x.id=d.submission_id";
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
  upgradeReference?: boolean | undefined;
};
function revoke(e: BotEngine, r: Edge) {
  const { s } = e;
  const owner = s.get<{ root: string }>(
    "SELECT root FROM project_steps WHERE edge=? LIMIT 1",
    r.edge_id,
  );
  if (owner) e.coordinator.stop(owner.root, "failed");
  s.run(
    "UPDATE form_deliveries SET state='revoked' WHERE edge_id=? AND state='pending'",
    r.edge_id,
  );
  for (const row of s.all<{ job_id: string }>(
    `SELECT a.job_id FROM card_attempts a
    JOIN form_deliveries d ON a.card_id=d.target_id AND a.round_no=d.round_no
    WHERE d.edge_id=?`,
    r.edge_id,
  )) {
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
    if (p.mode === "remove") {
      need(old, invalid);
      s.run("UPDATE card_edges SET enabled=0,revision=revision+1 WHERE edge_id=?", old.edge_id);
      revoke(e, old);
      s.event("workbench", old.edge_id, "removed", e.clock());
      return old.edge_id;
    }
    need(p.mode === "auto" || p.mode === "manual", invalid);
    const id =
      p.targetId ??
      createReceiver(
        s,
        p.botId ?? "",
        text(p.label ?? "", 80),
        p.instruction ? text(p.instruction, 512, true) : "",
      );
    const dst = card(s, id),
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
    need(from.bot_id !== to.bot_id && from.status === "active" && to.status === "active", stale);
    if (p.upgradeReference && !old) {
      // Upgrade only the selected direction. A failed cycle check rolls this
      // deletion back with the rest of the change, including receiver creation.
      need(
        s.run(
          `DELETE FROM task_links WHERE upstream IN (
        SELECT job_id FROM card_attempts WHERE card_id=?
      ) AND downstream IN (SELECT job_id FROM card_attempts WHERE card_id=?)`,
          src.card_id,
          id,
        ) === 1,
        stale,
      );
    }
    need(canTrigger(s, src.card_id, id, old?.edge_id), invalid);
    const key = old?.edge_id ?? uuid();
    if (old) {
      const changed =
        old.auto_submit !== Number(p.autoSubmit) ||
        from.auth_generation !== old.source_gen ||
        to.auth_generation !== old.target_gen;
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
    `SELECT r.* FROM card_edges r JOIN task_cards c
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
  const round = retry
    ? d.round_no
    : s.get<{ n: number }>(
        "UPDATE task_cards SET next_round=max(next_round,1)+1 WHERE card_id=? RETURNING next_round-1 n",
        dst.card_id,
      )!.n;
  need(round, invalid);
  if (!retry)
    need(
      s.run(
        "UPDATE form_deliveries SET state='accepted',round_no=? WHERE id=? AND state='pending'",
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

export async function submitLive(e: BotEngine, p: Submission, signal: AbortSignal) {
  const prepared = p.selection ? await prepareBinding(p.selection, signal) : undefined;
  need(!signal.aborted && !e.closing, stale);
  return commitForm(e, p, false, prepared);
}

function commitForm(
  e: BotEngine,
  p: Submission,
  automatic: boolean,
  prepared?: ReturnType<typeof sourceBinding>,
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
    need(!JSON.parse(src.scope_json).project, stale);
    const requestKey = automatic ? "receipt:" + p.key : p.key;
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
      const auto = r.mode === "auto" && !!to.auto_trigger_enabled;
      const did = uuid();
      s.run(
        "INSERT INTO form_deliveries(id,submission_id,edge_id,edge_rev,target_id,card_rev,state,automatic,reason) VALUES(?,?,?,?,?,?,'pending',?,?)",
        did,
        id,
        r.edge_id,
        r.revision,
        dst.card_id,
        dst.revision,
        +auto,
        r.mode === "auto" && !auto ? "自动接收已关闭" : "",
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
  return "id" in p ? commitResolution(e, p, prepared) : commitRetry(e, p, prepared);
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
export function referenceViews(s: BotStore) {
  return s.all<Route>(`SELECT DISTINCT 'ref-'||src.card_id||'-'||dst.card_id id,
    src.card_id sourceId,dst.card_id targetId,src.bot_id sourceBot,dst.bot_id targetBot,
    src.short_id sourceShort,dst.short_id targetShort,'reference' mode,0 autoSubmit,
    0 revision,'idle' status,0 pending
    FROM task_links l JOIN card_attempts a ON a.job_id=l.upstream JOIN card_attempts b ON b.job_id=l.downstream
    JOIN task_cards src ON src.card_id=a.card_id JOIN task_cards dst ON dst.card_id=b.card_id
    WHERE src.card_id!=dst.card_id`);
}
export function routeViews(s: BotStore) {
  return s
    .all<Route>(
      `SELECT r.edge_id id,source_id sourceId,target_id targetId,src.bot_id sourceBot,dst.bot_id targetBot,
 src.short_id sourceShort,dst.short_id targetShort,r.mode,r.auto_submit autoSubmit,r.revision,
 coalesce((SELECT root FROM project_steps ps WHERE ps.edge=r.edge_id LIMIT 1),'') projectId,
 (SELECT count(*) FROM form_deliveries WHERE edge_id=r.edge_id AND state='pending') pending,
 coalesce((SELECT j.status FROM form_deliveries d
 JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 JOIN job_runs j ON j.job_id=a.job_id WHERE d.edge_id=r.edge_id
 ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'needs_verification' THEN 1 WHEN 'needs_approval' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END,
 d.round_no DESC,a.attempt_no DESC LIMIT 1),'idle') status
 FROM card_edges r JOIN task_cards src ON src.card_id=r.source_id JOIN task_cards dst ON dst.card_id=r.target_id
 WHERE r.enabled=1 AND NOT EXISTS (
 SELECT 1 FROM project_steps ps JOIN project_runs pr ON pr.root=ps.root
 WHERE ps.edge=r.edge_id AND pr.state IN ('failed','completed','cancelled')) ORDER BY r.rowid`,
    )
    .map((r) => {
      if (r.pending && !["running", "needs_verification", "needs_approval"].includes(r.status))
        r.status = "pending";
      return r;
    });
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
    row.canProposePatch =
      !JSON.parse(job.scope_json).project &&
      job.status === "completed" &&
      job.depth < 2 &&
      used < limit &&
      !JSON.parse(job.scope_json).verificationOf &&
      tier(s, job) !== "L0_READONLY" &&
      liveDelivery(s, job);
    row.retryable =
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
  if (
    isTrialJob(j) ||
    isTrialRef(s, sourceCard(s, id)) ||
    !liveDelivery(s, j) ||
    JSON.parse(j.scope_json).formSource ||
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
