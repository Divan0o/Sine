import { hash, invalid, need } from "./guards.ts";
import { jobFor, isTrialJob } from "./domain.ts";
import type { BotStore } from "./store.ts";

// Count only jobs and pending deliveries the existing stop paths actually visit.
// UNION deduplicates a regular submission's self-parent and detects corrupt cycles.
export function cancellation(s: BotStore, id: string) {
  const job = jobFor(s, id);
  const root = isTrialJob(job) || JSON.parse(job.scope_json).project ? job.root_job_id : id;
  const rows = s.all<{ id: string; bot: string; state: string; independent: number; kind: string }>(
    `
 WITH RECURSIVE branch(id,independent) AS (
   SELECT ?,0
   UNION
   SELECT j.job_id,b.independent FROM branch b JOIN job_runs j ON j.parent_job_id=b.id
   UNION
   SELECT f.parent_id,1 FROM branch b JOIN form_submissions f ON f.origin=b.id WHERE f.parent_id!=b.id
   LIMIT 4097
 )
 SELECT j.job_id id,j.bot_id bot,j.status state,b.independent,'job' kind
 FROM branch b JOIN job_runs j ON j.job_id=b.id
 UNION ALL
 SELECT d.id,c.bot_id,d.state,b.independent,'pending'
 FROM branch b JOIN form_submissions f ON f.parent_id=b.id
 JOIN form_deliveries d ON d.submission_id=f.id JOIN task_cards c ON c.card_id=d.target_id
 WHERE d.state='pending' ORDER BY kind,id LIMIT 4097`,
    root,
  );
  need(rows.length > 0 && rows.length <= 4096, invalid);
  const live = rows.filter((r) =>
    ["queued", "running", "needs_approval", "blocked", "pending"].includes(r.state),
  );
  const ordinary = live.filter((r) => !r.independent);
  const others = (list: typeof rows) =>
    new Set(list.map((r) => r.bot).filter((b) => b !== job.bot_id)).size;
  return {
    jobId: id,
    digest: hash(JSON.stringify([id, rows])),
    ordinary: ordinary.length,
    independent: live.length - ordinary.length,
    otherBots: others(ordinary),
    totalOthers: others(live),
  };
}
