import { trialLimits } from "../../../../packages/contracts/src/sineHarness.ts";
import type { Variant } from "./contrast.ts";
import { modelProgress } from "./modelProof.ts";
import { sourceStatusSql, harnessText } from "./harnessInput.ts";
import { roundVariants } from "./modelProtocol.ts";
import type { BotSnapshot } from "@t3tools/contracts";
import { checkedTrialProof } from "./trialProof.ts";
import { botFor, jobFor } from "./domain.ts";
import { hash, invalid, need, protocolUUID, stale, text } from "./guards.ts";
import type { BotStore } from "./store.ts";
import { appearance } from "./tracks.ts";

type Snapshot = typeof BotSnapshot.Type;
type JobView = Snapshot["jobs"][number];
type BotView = Snapshot["bots"][number];
type List = {
  botId?: string | undefined;
  beforeId?: string | undefined;
  limit?: number | undefined;
  blocked?: boolean | undefined;
  threadIds?: readonly string[] | undefined;
};

export function botViews(s: BotStore, id?: string) {
  if (id !== undefined) botFor(s, id);
  return s
    .all<Omit<BotView, "ui_synth_json"> & { ui_synth_json: string; hidden: number }>(
      `SELECT bot_id id,role,EXISTS(SELECT 1 FROM removed_bots h WHERE h.bot_id=bots.bot_id) hidden,(SELECT revision FROM task_order_revisions r WHERE r.bot_id=bots.bot_id) orderRevision,display_name name,slug,status,thinking_level,ui_synth_json,model_id model,provider_id provider,
      auth_generation generation,autonomy_tier tier,auto_trigger_enabled armed,evo_enabled,coalesce(json_extract(budget_json,'$.fanout'),4) fanout
     FROM bots WHERE (? IS NULL OR bot_id=?) ORDER BY created_at,rowid`,
      id ?? null,
      id ?? null,
    )
    .map(({ hidden, ...b }) => ({
      ...b,
      ...(hidden ? { removed: true } : {}),
      ui_synth_json: appearance(b.ui_synth_json),
    }))
    .sort((a, b) => a.ui_synth_json.track_order - b.ui_synth_json.track_order);
}

export function pending(s: BotStore, now: number) {
  return pendingReviews(s, now).map(
    ({
      projectOnly: _projectOnly,
      localOnly: _localOnly,
      risk: _risk,
      active: _active,
      binding: _binding,
      conflict: _conflict,
      addition: _addition,
      ...ticket
    }) => ticket,
  );
}

export function pendingReviews(s: BotStore, now: number, ticketId?: string) {
  return s.all<
    Snapshot["tickets"][number] & {
      projectOnly: number;
      localOnly: number;
      risk: "L2" | "L3";
      active: number;
      binding: string;
      conflict: number;
      addition: string | null;
    }
  >(
    `SELECT t.ticket_id id,t.job_id jobId,t.decision_token token,t.title,t.rationale,t.a2ui_card_json card,t.expires_at expires,t.action_kind kind,
       t.payload_sha256 binding,j.thinking_level,
       (SELECT count(*) FROM job_attachments ja WHERE ja.job_id=j.job_id AND ja.mime<>'text/plain') imageCount,
       json_type(j.scope_json,'$.project') IS NOT NULL projectOnly,
       (json_type(j.scope_json,'$.workerPatch') IS NOT NULL OR json_type(j.scope_json,'$.delivery') IS NOT NULL OR json_type(j.scope_json,'$.attachments') IS NOT NULL OR json_type(j.scope_json,'$.experience') IS NOT NULL OR json_type(j.scope_json,'$.modelPlan') IS NOT NULL OR json_type(j.scope_json,'$.project') IS NOT NULL OR json_type(j.scope_json,'$.conversation') IS NOT NULL) localOnly,
       EXISTS(SELECT 1 FROM approval_tickets old WHERE old.job_id=t.job_id AND old.status='conflict') conflict,
       CASE WHEN t.action_kind='experience.append' THEN json_extract(j.scope_json,'$.offer.addition') END addition,
       t.risk_level risk, b.status='active' active, coalesce(json_extract(t.preview_json,'$.diff'),j.input_prompt) prompt,j.model_id model,j.provider_id provider,j.title name
     FROM approval_tickets t JOIN job_runs j ON j.job_id=t.job_id JOIN bots b ON b.bot_id=t.bot_id
     WHERE t.status='pending' AND t.expires_at>? AND t.auth_generation=b.auth_generation
       AND j.status='needs_approval' AND j.bot_id=t.bot_id AND j.auth_generation=t.auth_generation
       AND (? IS NULL OR t.ticket_id=?) ORDER BY t.created_at`,
    now,
    ticketId ?? null,
    ticketId ?? null,
  );
}

const receipt = `CASE WHEN a.receipt_json IS NULL THEN NULL WHEN json_extract(a.receipt_json,'$.via')='desktop'
    THEN CASE WHEN json_extract(a.receipt_json,'$.id')='manual' THEN 'manual' ELSE 'local' END ELSE 'provider' END`;
const jobSelect = `SELECT j.job_id id,
   CASE WHEN json_type(j.scope_json,'$.project') IS NOT NULL THEN j.root_job_id END projectId,
   ca.card_id cardId,tc.short_id cardShort,tc.label cardName,
   coalesce(CAST(ca.round_no AS TEXT),'') roundNo,
   (SELECT j2.job_id FROM card_attempts j2 WHERE j2.card_id=ca.card_id ORDER BY round_no DESC,attempt_no DESC LIMIT 1) cardLatest,j.bot_id botId,j.thinking_level,j.depth,j.provider_id provider,printf('#T-%03d',n.number) shortId,n.previous_id previousId,n.message message,
  (SELECT json_group_array(json_object('id',other.job_id,'shortId',printf('#T-%03d',other.number),'input',l.downstream=j.job_id))
    FROM task_links l JOIN task_numbers other ON other.job_id=CASE WHEN l.downstream=j.job_id THEN l.upstream ELSE l.downstream END
    WHERE l.upstream=j.job_id OR l.downstream=j.job_id) connections,j.workspace_mode workspaceMode,
   COALESCE(json_extract(j.scope_json,'$.effective'),(SELECT autonomy_tier FROM bots WHERE bot_id=j.bot_id)) effective,
   j.thread_id threadId, EXISTS(SELECT 1 FROM runlog_entries l WHERE l.job_id=j.job_id) skip_seven_day_archive,
   j.created_at createdAt,j.updated_at updatedAt,j.routine_id routineId,
   json_extract(j.scope_json,'$.harness') trialId,json_extract(j.scope_json,'$.round') trialRound,json_extract(j.scope_json,'$.role') variant,
   CASE WHEN json_extract(j.artifacts_json,'$[0].name')='result.md' THEN 'result.md'
     WHEN j.status='completed' AND a.action_kind='worktree.merge' THEN '已合并改动'
     WHEN j.status='completed' AND a.action_kind='experience.append' THEN 'EXPERIENCE.md'
     WHEN j.status='completed' AND a.action_kind='skill.draft' THEN '实测技能'
     WHEN j.status='completed' AND a.action_kind='routine.prompt' THEN '例程提示词'
     WHEN j.status='completed' AND a.action_kind='memory.append' THEN 'MEMORY.md' ELSE NULL END artifact,
   ${sourceStatusSql} sourceStatus,
   j.trigger_source source,j.input_prompt prompt,j.title name,j.model_id model,j.status,j.summary_md reply,j.error_code issue,
   a.action_id actionId,a.action_kind actionKind,a.attempt_count attempt,a.status execution,${receipt} receipt,
   CASE WHEN a.action_kind='provider.send' AND a.status='confirmed_success' AND json_extract(a.receipt_json,'$.via') IS NULL
     THEN json_extract(a.receipt_json,'$.id') END providerThreadId
   FROM job_runs j JOIN task_numbers n ON j.job_id=n.job_id
   LEFT JOIN card_attempts ca ON ca.job_id=j.job_id
   LEFT JOIN task_cards tc ON tc.card_id=ca.card_id
   LEFT JOIN action_executions a ON a.rowid=(
     SELECT rowid FROM action_executions WHERE job_id=j.job_id ORDER BY created_at DESC,rowid DESC LIMIT 1)`;

type SourceStatus = Exclude<JobView["sourceStatus"], null | undefined>;
type RawConnection = JobView["connections"][number];

function verifiedSourceStatus(
  state: JobView["sourceStatus"],
  reply: string | null,
): JobView["sourceStatus"] {
  if (state !== "available") return state;
  try {
    harnessText(reply, trialLimits.input);
    return "available";
  } catch {
    return "unverified";
  }
}

export function jobs(s: BotStore, query: string, ...args: (string | number)[]) {
  const rows = s.all<JobView>(jobSelect + " " + query, ...args).map((j) => ({
    row: j,
    connections: JSON.parse(String(j.connections)) as RawConnection[],
  }));
  const upstreamIds = [
    ...new Set(
      rows.flatMap(({ connections }) =>
        connections.filter((c) => Boolean(c.input)).map((c) => c.id),
      ),
    ),
  ];
  const upstreamStatus = new Map<string, SourceStatus>();
  if (upstreamIds.length > 0) {
    for (const src of s.all<{
      id: string;
      state: JobView["sourceStatus"];
      reply: string | null;
      archived: number;
    }>(
      `SELECT j.job_id id,${sourceStatusSql} state,j.summary_md reply,
         EXISTS(SELECT 1 FROM bots b WHERE b.bot_id=j.bot_id AND b.status='archived') archived
       FROM job_runs j
       WHERE j.job_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(upstreamIds),
    )) {
      // Links use the continuation's text policy, not Harness's shorter input limit.
      let state: SourceStatus = src.archived ? "stale" : (src.state ?? "unverified");
      if (state === "available") {
        try {
          text(src.reply, 32768, true);
        } catch {
          state = "unverified";
        }
      }
      upstreamStatus.set(src.id, state);
    }
  }
  return rows.map(({ row: j, connections }) => ({
    ...j,
    connections: connections.map((c) =>
      c.input ? { ...c, sourceStatus: upstreamStatus.get(c.id) ?? "unverified" } : c,
    ),
    sourceStatus: verifiedSourceStatus(j.sourceStatus, j.reply),
    providerThreadId: protocolUUID(j.providerThreadId) ? j.providerThreadId : null,
  }));
}
function logged(items: readonly JobView[]) {
  return [
    ...new Set(
      items
        .flatMap((j) => (j.skip_seven_day_archive ? [j.threadId, j.providerThreadId] : []))
        .filter(protocolUUID),
    ),
  ];
}

// Expand primary keys first. No scan of old terminal rows or ledger entries per frame.
// Pending decisions and unknown outcomes are never truncated.
export function recent(s: BotStore, live?: ReadonlyMap<string, { text: string }>) {
  const items = jobs(
    s,
    `WHERE j.rowid IN (
      WITH visible AS (
      SELECT rowid AS pos FROM job_runs WHERE status IN ('running','queued','needs_approval','needs_verification')
      UNION SELECT rowid FROM (SELECT rowid FROM job_runs WHERE status='blocked' AND error_code IS NOT 'project_wait' ORDER BY updated_at DESC,rowid DESC LIMIT 32)
      UNION SELECT rowid FROM (SELECT rowid FROM job_runs ORDER BY updated_at DESC,rowid DESC LIMIT 32)
      )
      SELECT pos FROM visible
      UNION SELECT j3.rowid FROM job_runs j3 WHERE j3.job_id IN (
        SELECT (SELECT latest.job_id FROM card_attempts latest WHERE latest.card_id=old.card_id
          ORDER BY round_no DESC,attempt_no DESC LIMIT 1)
        FROM card_attempts old JOIN job_runs origin ON origin.job_id=old.job_id
        WHERE origin.status IN ('running','queued','needs_approval','needs_verification')
      )
      UNION SELECT rowid FROM job_runs WHERE root_job_id IN (
        SELECT root_job_id FROM job_runs WHERE rowid IN (SELECT pos FROM visible) AND json_extract(scope_json,'$.harness') IS NOT NULL
      )
    ) AND json_extract(j.scope_json,'$.formSource') IS NULL ORDER BY j.updated_at DESC,j.rowid DESC`,
  );
  return {
    jobs: items.map((j) =>
      j.status === "running" && live?.has(j.id) ? { ...j, partial: live.get(j.id)!.text } : j,
    ),
    trials: trialViews(
      s,
      "WHERE t.trial_id IN (SELECT value FROM json_each(?)) ORDER BY t.rowid DESC",
      JSON.stringify(items.filter((j) => j.variant === "coordinator").map((j) => j.trialId)),
    ),
    loggedThreads: logged(items),
    blockedCount: s.get<{ n: number }>("SELECT count(*) n FROM job_runs WHERE status='blocked'")!.n,
    handoffs: s.all<Snapshot["handoffs"][number]>(
      `SELECT handoff_id id,from_job_id fromJob,to_job_id toJob,from_bot_id fromBot,to_bot_id toBot,status,updated_at updatedAt
      FROM handoff_edges WHERE rowid IN (SELECT rowid FROM handoff_edges WHERE status IN ('dispatched','accepted')
        UNION SELECT rowid FROM (SELECT rowid FROM handoff_edges ORDER BY updated_at DESC,rowid DESC LIMIT 64))
      ORDER BY updated_at DESC,rowid DESC`,
    ),
  };
}

// Archive checks use only the local session and the provider's acknowledged
// thread. Do not treat local actions or manual acknowledgements as provider IDs.
function loggedSubset(s: BotStore, ids: readonly string[]) {
  need(ids.length > 0 && ids.length <= 128 && ids.every(protocolUUID), invalid);
  return s
    .all<{ id: string }>(
      `WITH requested AS (SELECT DISTINCT value AS id FROM json_each(?))
     SELECT id FROM requested r WHERE
       EXISTS(SELECT 1 FROM job_runs j JOIN runlog_entries l USING(job_id) WHERE j.thread_id=r.id)
       OR EXISTS(SELECT 1 FROM action_executions a JOIN runlog_entries l USING(job_id)
         WHERE a.action_kind='provider.send' AND a.status='confirmed_success' AND json_extract(a.receipt_json,'$.via') IS NULL
           AND json_extract(a.receipt_json,'$.id')=r.id)`,
      JSON.stringify(ids),
    )
    .map((r) => r.id);
}

export function listJobs(s: BotStore, p: List) {
  if (p.threadIds !== undefined) {
    need(!p.botId && !p.beforeId && p.limit === undefined && p.blocked === undefined, invalid);
    return { jobs: [], beforeId: null, loggedThreads: loggedSubset(s, p.threadIds) };
  }
  const limit = p.limit ?? 32;
  need(Number.isSafeInteger(limit) && limit > 0 && limit <= 64, invalid);
  const where: string[] = ["json_extract(j.scope_json,'$.formSource') IS NULL"],
    args: (string | number)[] = [];
  if (p.botId !== undefined) {
    botFor(s, p.botId);
    where.push("j.bot_id=?");
    args.push(p.botId);
  }
  if (p.blocked) where.push("j.status='blocked'");
  if (p.beforeId !== undefined) {
    const anchor = s.get<{ seq: number; bot_id: string }>(
      "SELECT rowid seq,bot_id FROM job_runs WHERE job_id=?",
      p.beforeId,
    );
    need(anchor && (!p.botId || p.botId === anchor.bot_id), stale);
    where.push("j.rowid<?");
    args.push(anchor.seq);
  }
  const items = jobs(
    s,
    (where.length ? "WHERE " + where.join(" AND ") : "") + " ORDER BY j.rowid DESC LIMIT ?",
    ...args,
    limit + 1,
  );
  const more = items.length > limit;
  if (more) items.pop();
  return { jobs: items, beforeId: more ? items.at(-1)!.id : null, loggedThreads: logged(items) };
}

// Show the reviewed bytes only after matching both the approved payload and
// its preview digest. Do not forward the ledger, tokens, repository or paths.
export function jobDetail(s: BotStore, id: string) {
  const [job] = jobs(s, "WHERE j.job_id=?", id);
  need(job, invalid);
  const actions = s
    .all<{
      kind: string;
      status: string;
      attempt: number;
      receipt: string | null;
      preview: string | null;
      payload: string;
      digest: string;
    }>(
      `SELECT a.action_kind kind,a.status,a.attempt_count attempt,${receipt} receipt,
       a.payload_json payload,a.payload_sha256 digest,json_extract(t.preview_json,'$.diff') preview
     FROM action_executions a LEFT JOIN approval_tickets t ON t.ticket_id=a.ticket_id
      AND t.status='approved' AND t.job_id=a.job_id AND t.bot_id=a.bot_id AND t.action_kind=a.action_kind
      AND t.payload_sha256=a.payload_sha256 AND t.payload_json=a.payload_json
     WHERE a.job_id=? ORDER BY a.created_at,a.rowid`,
      id,
    )
    .map(({ payload, digest, preview, ...view }) => {
      if (
        preview !== null &&
        (["worktree.merge", "worktree.apply", "sandbox.run", "handoff_escalation"].includes(
          view.kind,
        ) ||
          job.trialId)
      ) {
        need(
          hash(payload) === digest &&
            JSON.parse(payload).preview === hash(text(preview, 65536, true)),
          invalid,
        );
        return { ...view, preview };
      }
      return { ...view, preview: null };
    });
  return { job, actions };
}

type TrialView = Snapshot["trials"][number];
type StoredView = Omit<TrialView, "candidateIds"> & { candidateIds: string };

// The cursor projection and history share an allowlist. Never include raw
// scopes, approval credentials or the material used to generate a plan.
function trialViews(s: BotStore, where: string, ...args: (string | number)[]): TrialView[] {
  return s
    .all<StoredView>(
      `SELECT t.trial_id id,t.bot_id botId,t.root_job_id rootJobId,
    t.ref_job_id refJobId,t.candidate_ids_json candidateIds,t.mode,t.budget_k k,t.status,
    t.engine,g.status authorizationStatus,p.action_kind proposalKind,
    CASE WHEN p.status='pending' AND EXISTS(SELECT 1 FROM approval_tickets prior WHERE prior.job_id=t.root_job_id AND prior.status='conflict') THEN 'reconfirm'
      WHEN p.status='approved' AND r.status='completed' AND a.status='confirmed_success' THEN 'applied'
      WHEN p.status='approved' AND r.status IN ('failed','blocked','cancelled','needs_verification') THEN r.status
      ELSE p.status END proposalStatus,
    t.adopted_variant adopted,t.created_at createdAt,t.updated_at updatedAt FROM harness_trials t
    JOIN job_runs r ON r.job_id=t.root_job_id
    LEFT JOIN approval_tickets g ON g.ticket_id=t.authorization_ticket_id AND g.job_id=t.root_job_id
    LEFT JOIN approval_tickets p ON p.ticket_id=t.proposal_ticket_id AND p.job_id=t.root_job_id
    LEFT JOIN action_executions a ON a.ticket_id=p.ticket_id AND a.job_id=t.root_job_id ` + where,
      ...args,
    )
    .map((row) => {
      const candidateIds: unknown = JSON.parse(row.candidateIds);
      need(
        protocolUUID(row.refJobId) &&
          Array.isArray(candidateIds) &&
          candidateIds.length === 2 &&
          candidateIds.every(protocolUUID),
        invalid,
      );
      return { ...row, candidateIds };
    });
}
export function listTrials(s: BotStore, p: Pick<List, "botId" | "beforeId" | "limit">) {
  const limit = p.limit ?? 32;
  need(Number.isSafeInteger(limit) && limit > 0 && limit <= 64, invalid);
  const where: string[] = [],
    args: (string | number)[] = [];
  if (p.botId !== undefined) {
    botFor(s, p.botId);
    where.push("t.bot_id=?");
    args.push(p.botId);
  }
  if (p.beforeId !== undefined) {
    const anchor = s.get<{ pos: number; owner: string }>(
      "SELECT rowid pos,bot_id owner FROM harness_trials WHERE trial_id=?",
      p.beforeId,
    );
    need(anchor && (!p.botId || anchor.owner === p.botId), stale);
    where.push("t.rowid<?");
    args.push(anchor.pos);
  }
  return trialViews(
    s,
    (where.length ? "WHERE " + where.join(" AND ") : "") + " ORDER BY t.rowid DESC LIMIT ?",
    ...args,
    limit,
  );
}

export function getTrial(s: BotStore, id: string) {
  const [t] = trialViews(s, "WHERE t.trial_id=?", id);
  need(t, invalid);
  const variants: { id: Variant; output: string }[] = [];
  if (t.status !== "completed") {
    const partial = t.engine === "model" && (t.status === "failed" || t.status === "cancelled");
    return {
      ...t,
      adopted: null,
      summary: null,
      variants,
      rounds: [],
      lesson: null,
      ...(partial ? { progress: modelProgress(s, jobFor(s, t.rootJobId)) } : {}),
    };
  }
  const proof = checkedTrialProof(s, jobFor(s, t.rootJobId));
  const rounds = (proof.rounds ?? []).map((r) => ({
    round: r.round,
    general: r.strategies.general,
    domain: r.strategies.domain,
    adopted: r.adopted,
    rationale: r.rationale,
    variants: roundVariants(r),
  }));
  return {
    ...t,
    summary: proof.summary,
    variants: proof.variants,
    rounds,
    ...(proof.selectedRound ? { selectedRound: proof.selectedRound } : {}),
    lesson: proof.lesson || null,
  };
}
