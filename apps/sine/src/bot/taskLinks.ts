import type * as NodeSqlite from "node:sqlite";
import type { BotStore } from "./store.ts";

const MAX_UPSTREAMS = 4;

function validPair(sourceId: unknown, targetId: unknown): boolean {
  return (
    typeof sourceId === "string" &&
    typeof targetId === "string" &&
    sourceId.trim().length > 0 &&
    targetId.trim().length > 0 &&
    sourceId !== targetId
  );
}

function canonicalCard(s: BotStore, id: string): string {
  return (
    s.get<{ card_id: string }>("SELECT card_id FROM card_attempts WHERE job_id = ?", id)?.card_id ??
    id
  );
}

// Keep canTrigger (canonical card_id graph across task_numbers, task_links,
// card_edges, handoff_edges and active parent jobs) and canLink (raw job_id
// task_numbers/task_links graph on DatabaseSync) independent because their
// node domains are not equivalent (e.g., multiple attempts on one card count
// as 1 upstream in canTrigger but separately in canLink).
export function canTrigger(
  s: BotStore,
  sourceId: string,
  targetId: string,
  ignoreEdgeId?: string,
): boolean {
  if (!validPair(sourceId, targetId)) {
    return false;
  }
  if (
    ignoreEdgeId !== undefined &&
    (typeof ignoreEdgeId !== "string" || ignoreEdgeId.length === 0)
  ) {
    return false;
  }

  const sourceCard = canonicalCard(s, sourceId);
  const targetCard = canonicalCard(s, targetId);
  if (sourceCard === targetCard) {
    return false;
  }

  const ignoreId = ignoreEdgeId ?? null;
  const row = s.get<{ blocked: number }>(
    `WITH RECURSIVE
       edges(src, dst) AS (
         SELECT COALESCE(sa.card_id, n.previous_id), COALESCE(da.card_id, n.job_id)
         FROM task_numbers n
         LEFT JOIN card_attempts sa ON sa.job_id = n.previous_id
         LEFT JOIN card_attempts da ON da.job_id = n.job_id
         WHERE n.previous_id IS NOT NULL
           AND COALESCE(sa.card_id, n.previous_id) <> COALESCE(da.card_id, n.job_id)
         UNION
         SELECT COALESCE(sa.card_id, l.upstream), COALESCE(da.card_id, l.downstream)
         FROM task_links l
         LEFT JOIN card_attempts sa ON sa.job_id = l.upstream
         LEFT JOIN card_attempts da ON da.job_id = l.downstream
         WHERE COALESCE(sa.card_id, l.upstream) <> COALESCE(da.card_id, l.downstream)
         UNION
         SELECT e.source_id, e.target_id
         FROM card_edges e
         WHERE e.enabled = 1
           AND (? IS NULL OR e.edge_id <> ?)
           AND e.source_id <> e.target_id
         UNION
         SELECT COALESCE(sa.card_id, h.from_job_id), COALESCE(da.card_id, h.to_job_id)
         FROM handoff_edges h
         LEFT JOIN card_attempts sa ON sa.job_id = h.from_job_id
         LEFT JOIN card_attempts da ON da.job_id = h.to_job_id
         WHERE h.status IN ('dispatched', 'accepted')
           AND COALESCE(sa.card_id, h.from_job_id) <> COALESCE(da.card_id, h.to_job_id)
         UNION
         SELECT COALESCE(sa.card_id, j.parent_job_id), COALESCE(da.card_id, j.job_id)
         FROM job_runs j
         LEFT JOIN card_attempts sa ON sa.job_id = j.parent_job_id
         LEFT JOIN card_attempts da ON da.job_id = j.job_id
         WHERE j.parent_job_id IS NOT NULL
           AND j.status NOT IN ('completed', 'cancelled', 'failed', 'expired')
           AND NOT EXISTS (
             SELECT 1
             FROM handoff_edges h
             WHERE h.from_job_id = j.parent_job_id
               AND h.to_job_id = j.job_id
               AND h.status IN ('cancelled', 'failed')
           )
           AND COALESCE(sa.card_id, j.parent_job_id) <> COALESCE(da.card_id, j.job_id)
       ),
       explicit_upstreams(src) AS (
         SELECT COALESCE(sa.card_id, l.upstream)
         FROM task_links l
         LEFT JOIN card_attempts sa ON sa.job_id = l.upstream
         LEFT JOIN card_attempts da ON da.job_id = l.downstream
         WHERE COALESCE(da.card_id, l.downstream) = ?
           AND COALESCE(sa.card_id, l.upstream) <> ?
         UNION
         SELECT e.source_id
         FROM card_edges e
         WHERE e.enabled = 1
           AND e.target_id = ?
           AND (? IS NULL OR e.edge_id <> ?)
           AND e.source_id <> ?
       ),
       reach(node) AS (
         SELECT ?
         UNION
         SELECT e.dst
         FROM edges e
         JOIN reach r ON e.src = r.node
       )
     SELECT (
       EXISTS (SELECT 1 FROM explicit_upstreams WHERE src = ?)
       OR (SELECT COUNT(*) FROM explicit_upstreams) >= ?
       OR EXISTS (SELECT 1 FROM reach WHERE node = ?)
     ) AS blocked`,
    ignoreId,
    ignoreId,
    targetCard,
    targetCard,
    targetCard,
    ignoreId,
    ignoreId,
    targetCard,
    targetCard,
    sourceCard,
    MAX_UPSTREAMS,
    sourceCard,
  );

  return row?.blocked === 0;
}

export function canLink(
  db: NodeSqlite.DatabaseSync,
  upstream: string,
  downstream: string,
): boolean {
  if (!validPair(upstream, downstream)) {
    return false;
  }

  const row = db
    .prepare(
      `WITH RECURSIVE reach(node) AS (
         SELECT ?
         UNION SELECT job_id FROM task_numbers JOIN reach ON previous_id=reach.node
         UNION
         SELECT l.downstream
         FROM task_links AS l
         JOIN reach AS r ON l.upstream = r.node
       )
       SELECT (
         EXISTS (
           SELECT 1
           FROM task_links
           WHERE upstream = ? AND downstream = ?
         )
         OR (
           SELECT COUNT(*)
           FROM task_links
           WHERE downstream = ?
         ) >= ?
         OR EXISTS (
           SELECT 1
           FROM reach
           WHERE node = ?
         )
       ) AS blocked`,
    )
    .get(downstream, upstream, downstream, downstream, MAX_UPSTREAMS, upstream) as
    | { blocked: number }
    | undefined;

  return row?.blocked === 0;
}
