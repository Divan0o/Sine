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
import { hash, invalid, need, protocolUUID, stale, text } from "./guards.ts";
import { sourceStatusSql } from "./harnessInput.ts";
import { canTrigger } from "./taskLinks.ts";
import { planHandoff } from "./policy.ts";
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
  "SELECT d.*,x.parent_id,x.body FROM form_deliveries d JOIN form_submissions x ON x.id=d.submission_id";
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
    else if (j.status === "completed") e.stopDescendants(j.job_id, e.clock());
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
function allowed(e: BotEngine, parent: Job, r: Edge) {
  const { s } = e;
  const from = botFor(s, parent.bot_id),
    to = botFor(s, card(s, r.target_id).bot_id);
  return (
    !!r.enabled &&
    from.status === "active" &&
    from.bot_id === card(s, r.source_id).bot_id &&
    to.status === "active" &&
    from.auth_generation === r.source_gen &&
    to.auth_generation === r.target_gen &&
    parent.status === "completed" &&
    !isTrialJob(parent) &&
    authorized(s, parent, e.provider)
  );
}
function accept(
  e: BotEngine,
  d: Delivery,
  retry?: { attempt: number; previous: string; key: string },
) {
  const { s } = e,
    now = e.clock();
  const r = edge(s, d.edge_id),
    dst = card(s, d.target_id),
    parent = jobFor(s, d.parent_id),
    root = jobFor(s, parent.root_job_id);
  const to = botFor(s, dst.bot_id);
  need(retry ? d.state === "accepted" : d.state === "pending", stale);
  function refuse(reason: string) {
    need(!retry, stale);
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
  const count = s.get<{ n: number }>(
    "SELECT count(*) n FROM job_runs WHERE root_job_id=? AND parent_job_id IS NOT NULL",
    root.job_id,
  )!.n;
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
    effective: plan.effective,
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
  s.run(
    "INSERT INTO handoff_edges VALUES(?,?,?,?,?,?,?,'dispatched',?,?)",
    uuid(),
    parent.job_id,
    id,
    parent.bot_id,
    to.bot_id,
    JSON.stringify(scope),
    prompt,
    now,
    now,
  );
  bindAttempt(s, dst.card_id, id, round, attempt);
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
  includeResult: boolean;
  newWork: boolean;
};
export function submitForm(e: BotEngine, p: Submission, automatic = false) {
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
    need(bot.status === "active" && authorized(s, src, e.provider) && !isTrialJob(src), stale);
    const output = s.get<{ verdict: string; summary_md: string }>(
      `SELECT ` + sourceStatusSql + ` AS verdict,j.summary_md FROM job_runs j WHERE j.job_id=?`,
      src.job_id,
    );
    need(output?.verdict === "available", stale);
    const rows = p.targets.map((target) => {
      const r = edge(s, target.edgeId);
      need(r.source_id === origin && r.revision === target.revision && allowed(e, src, r), stale);
      if (bot.role === "worker") need(automatic, invalid);
      if (automatic) need(r.auto_submit && !p.newWork && p.includeResult, invalid);
      return r;
    });
    need(!p.newWork || (!automatic && bot.role !== "worker" && src.depth === 0), invalid);
    const body = text(
      [
        text(p.title, 80),
        text(p.goal, 900, true),
        p.checks && "验收 · " + text(p.checks, 420, true),
        p.constraints && "限制 · " + text(p.constraints, 420, true),
        p.includeResult && "已确认交付物\n" + output.summary_md,
      ]
        .filter(Boolean)
        .join("\n"),
      3500,
      true,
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
    for (const r of rows) {
      const dst = card(s, r.target_id),
        to = botFor(s, dst.bot_id);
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
      if (auto) accept(e, s.get<Delivery>(byDelivery + " WHERE d.id=?", did)!);
    }
    s.event("workbench", id, "submitted", now);
    return id;
  });
}
export function resolveForm(e: BotEngine, p: { id: string; accept: boolean }) {
  const { s } = e;
  return s.tx(() => {
    const d = s.get<Delivery>(byDelivery + " WHERE d.id=?", p.id);
    need(d, invalid);
    if (d.state !== "pending") return d.id;
    if (p.accept) accept(e, d);
    else
      need(
        s.run(
          "UPDATE form_deliveries SET state='declined' WHERE id=? AND state='pending'",
          p.id,
        ) === 1,
        stale,
      );
    s.event("workbench", d.id, "resolved", e.clock());
    return d.id;
  });
}
export function retryForm(e: BotEngine, p: { jobId: string; key: string }) {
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
    return accept(e, d, { previous: j.job_id, key: p.key, attempt: scope.attempt + 1 });
  });
}

type Route = {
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
 (SELECT count(*) FROM form_deliveries WHERE edge_id=r.edge_id AND state='pending') pending,
 coalesce((SELECT j.status FROM form_deliveries d
 JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 JOIN job_runs j ON j.job_id=a.job_id WHERE d.edge_id=r.edge_id
 ORDER BY CASE j.status WHEN 'running' THEN 0 WHEN 'needs_verification' THEN 1 WHEN 'needs_approval' THEN 2 WHEN 'queued' THEN 3 ELSE 4 END,
 d.round_no DESC,a.attempt_no DESC LIMIT 1),'idle') status
 FROM card_edges r JOIN task_cards src ON src.card_id=r.source_id JOIN task_cards dst ON dst.card_id=r.target_id
 WHERE r.enabled=1 ORDER BY r.rowid`,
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
  return { rows: rows.slice(0, 10), more: rows.length > 10 };
}

// Capture eligible routes with the successful receipt. Reopening the daemon never
// scans historical answers and cannot apply newly created routes to old jobs.
export function recordOutput(e: BotEngine, id: string, status: string) {
  const { s } = e;
  if (status !== "completed") {
    s.run(
      "UPDATE form_deliveries SET state='revoked' WHERE state='pending' AND submission_id IN (SELECT id FROM form_submissions WHERE parent_id=?)",
      id,
    );
    return;
  }
  const j = jobFor(s, id);
  if (isTrialJob(j) || JSON.parse(j.scope_json).formSource || !j.summary_md) return;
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
export function liveDelivery(s: BotStore, j: Job): boolean {
  const scope = JSON.parse(j.scope_json);
  if (scope.workerPatch) {
    if (!j.parent_job_id || j.parent_job_id !== scope.workerPatch.sourceJobId) return false;
    const src = jobFor(s, j.parent_job_id);
    return (
      src.status === "completed" &&
      src.bot_id === j.bot_id &&
      src.depth + 1 === j.depth &&
      liveDelivery(s, src)
    );
  }
  return (
    !scope.delivery ||
    !!s.get(
      `SELECT 1 FROM form_deliveries d
 JOIN card_edges r ON r.edge_id=d.edge_id AND r.revision=d.edge_rev
 JOIN task_cards c ON c.card_id=d.target_id AND c.revision=d.card_rev
 JOIN card_attempts a ON a.card_id=d.target_id AND a.round_no=d.round_no
 JOIN bots b ON b.bot_id=c.bot_id
 JOIN task_cards src ON src.card_id=r.source_id JOIN bots sender ON sender.bot_id=src.bot_id
 WHERE d.id=? AND a.job_id=? AND d.state='accepted' AND r.enabled=1 AND b.auth_generation=r.target_gen
 AND b.status='active' AND sender.auth_generation=r.source_gen AND sender.status='active'`,
      scope.delivery,
      j.job_id,
    )
  );
}
export function takeCard(e: BotEngine, j: Job) {
  const { s } = e,
    scope = JSON.parse(j.scope_json);
  if (!scope.delivery) return !scope.workerPatch || liveDelivery(s, j);
  return s.tx(() => {
    if (!liveDelivery(s, j) || !authorized(s, j, e.provider)) {
      if (j.status === "running" || j.status === "queued") e.stop(j.job_id, e.clock());
      return false;
    }
    return (
      s.run(
        `INSERT INTO card_leases(card_id,job_id) VALUES(?,?)
    ON CONFLICT(card_id) DO UPDATE SET job_id=excluded.job_id WHERE job_id=excluded.job_id`,
        scope.card,
        j.job_id,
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
