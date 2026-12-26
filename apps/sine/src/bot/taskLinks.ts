import type * as NodeSqlite from "node:sqlite";

const MAX_UPSTREAMS = 4;

export function canLink(
  db: NodeSqlite.DatabaseSync,
  upstream: string,
  downstream: string,
): boolean {
  if (
    typeof upstream !== "string" ||
    typeof downstream !== "string" ||
    upstream.trim().length === 0 ||
    downstream.trim().length === 0 ||
    upstream === downstream
  ) {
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
