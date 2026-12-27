import { botFor, editableBot } from "./domain.ts";
import { invalid, need, protocolUUID, stale } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import { jobs } from "./projections.ts";
import type { BotStore } from "./store.ts";

export const orderMigration: string = `
CREATE TABLE IF NOT EXISTS task_order (
  job_id   TEXT PRIMARY KEY REFERENCES job_runs(job_id) ON DELETE CASCADE,
  bot_id   TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  position INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_order_bot_pos ON task_order(bot_id, position);
CREATE TABLE IF NOT EXISTS task_order_revisions (
  bot_id   TEXT PRIMARY KEY REFERENCES bots(bot_id) ON DELETE CASCADE,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revision) = 'integer' AND revision >= 0)
);
INSERT OR IGNORE INTO task_order_revisions(bot_id, revision)
SELECT bot_id, 0 FROM bots;
INSERT OR IGNORE INTO task_order(job_id, bot_id, position)
SELECT n.job_id, j.bot_id, n.number
FROM task_numbers n
JOIN job_runs j ON j.job_id = n.job_id
ORDER BY n.number;
CREATE TRIGGER IF NOT EXISTS init_task_order AFTER INSERT ON task_numbers
BEGIN
  INSERT INTO task_order(job_id, bot_id, position)
  SELECT NEW.job_id, j.bot_id, NEW.number
  FROM job_runs j
  WHERE j.job_id = NEW.job_id;
END;
CREATE TRIGGER IF NOT EXISTS init_task_order_revision AFTER INSERT ON bots
BEGIN
  INSERT OR IGNORE INTO task_order_revisions(bot_id, revision) VALUES(NEW.bot_id, 0);
END;
`;

export type MoveTaskInput = {
  botId: string;
  jobId: string;
  beforeId: string | null;
  revision: number;
};

export type TrackPageInput = {
  botId: string;
  afterId?: string | undefined;
  revision?: number | undefined;
  limit?: number | undefined;
  anchorId?: string | undefined;
};

export type TaskSearchHit = {
  id: string;
  botId: string;
  shortId: string;
  name: string;
  status: string;
  trialId: string | null;
  variant: string | null;
  trialRound: number | null;
};

type OrderRow = {
  job_id: string;
  bot_id: string;
  position: number;
  root_job_id: string;
  has_harness: number;
  role: string | null;
};

const orderSelect = `
  SELECT o.job_id, o.bot_id, o.position, j.root_job_id,
    CASE WHEN json_type(j.scope_json, '$.harness') IS NOT NULL AND json_type(j.scope_json, '$.harness') != 'null' THEN 1 ELSE 0 END has_harness,
    json_extract(j.scope_json, '$.role') role
  FROM task_order o
  JOIN job_runs j ON j.job_id = o.job_id
`;

const leaderPredicate = `
  NOT (
    json_type(j.scope_json, '$.harness') IS NOT NULL
    AND json_type(j.scope_json, '$.harness') != 'null'
    AND (
      j.job_id != j.root_job_id
      OR (json_extract(j.scope_json, '$.role') IS NOT NULL AND json_extract(j.scope_json, '$.role') != 'coordinator')
    )
    AND EXISTS (
      SELECT 1 FROM task_order po
      WHERE po.job_id = j.root_job_id AND po.bot_id = o.bot_id AND po.job_id != o.job_id
    )
  )
`;

function isHarness(row: Pick<OrderRow, "has_harness">): boolean {
  return row.has_harness === 1;
}

function isHarnessChild(row: OrderRow): boolean {
  return (
    isHarness(row) &&
    (row.job_id !== row.root_job_id || (row.role !== null && row.role !== "coordinator"))
  );
}

function readRevision(s: BotStore, botId: string): number {
  return (
    s.get<{ revision: number }>("SELECT revision FROM task_order_revisions WHERE bot_id=?", botId)
      ?.revision ?? 0
  );
}

function resolveLeader(s: BotStore, botId: string, jobId: string): OrderRow {
  const row = s.get<OrderRow>(`${orderSelect} WHERE o.job_id = ?`, jobId);
  need(row && row.bot_id === botId, stale);
  if (isHarnessChild(row) && row.root_job_id !== row.job_id) {
    const root = s.get<OrderRow>(
      `${orderSelect} WHERE o.job_id = ? AND o.bot_id = ?`,
      row.root_job_id,
      botId,
    );
    if (root) return root;
  }
  return row;
}

export function moveTask(e: BotEngine, p: MoveTaskInput): { revision: number } {
  const { s } = e;
  need(protocolUUID(p.botId) && protocolUUID(p.jobId), invalid);
  need(p.beforeId === null || protocolUUID(p.beforeId), invalid);
  need(Number.isSafeInteger(p.revision) && p.revision >= 0, invalid);

  return s.tx(() => {
    need(editableBot(s, p.botId).status !== "archived", invalid);
    const currentRevision = readRevision(s, p.botId);
    need(currentRevision === p.revision, stale);

    const rows = s.all<OrderRow>(
      `${orderSelect} WHERE o.bot_id = ? ORDER BY o.position ASC, o.job_id ASC`,
      p.botId,
    );
    const byId = new Map<string, OrderRow>(rows.map((r) => [r.job_id, r]));

    const target = byId.get(p.jobId);
    need(target, invalid);
    need(!isHarnessChild(target), invalid);

    if (p.beforeId !== null) {
      need(p.beforeId !== p.jobId, invalid);
      const before = byId.get(p.beforeId);
      if (!before) {
        const other = s.get<{ bot_id: string }>(
          "SELECT bot_id FROM job_runs WHERE job_id=?",
          p.beforeId,
        );
        need(!other, invalid);
        need(false, stale);
      }
      need(!isHarnessChild(before!), invalid);
    }

    const groups: Array<{ key: string; members: OrderRow[] }> = [];
    const groupByKey = new Map<string, { key: string; members: OrderRow[] }>();
    const deferredChildren: OrderRow[] = [];

    for (const row of rows) {
      const root =
        isHarnessChild(row) && row.root_job_id !== row.job_id
          ? byId.get(row.root_job_id)
          : undefined;
      if (root) {
        deferredChildren.push(row);
        continue;
      }
      const group = { key: row.job_id, members: [row] };
      groups.push(group);
      groupByKey.set(row.job_id, group);
    }

    for (const child of deferredChildren) {
      const group = groupByKey.get(child.root_job_id);
      if (group) {
        group.members.push(child);
      } else {
        const fallback = { key: child.job_id, members: [child] };
        groups.push(fallback);
        groupByKey.set(child.job_id, fallback);
      }
    }

    const fromIdx = groups.findIndex((g) => g.key === p.jobId);
    need(fromIdx >= 0, invalid);
    const [moving] = groups.splice(fromIdx, 1);
    need(moving, invalid);

    if (p.beforeId === null) {
      groups.push(moving);
    } else {
      const insertAt = groups.findIndex((g) => g.key === p.beforeId);
      need(insertAt >= 0, stale);
      groups.splice(insertAt, 0, moving);
    }

    const ordered = groups.flatMap((g) => g.members);
    const orderChanged = ordered.some((row, idx) => row.job_id !== rows[idx]?.job_id);
    if (!orderChanged) return { revision: currentRevision };

    const changed = ordered
      .map((row, idx) => ({ jobId: row.job_id, oldPos: row.position, newPos: rows[idx]!.position }))
      .filter((item) => item.oldPos !== item.newPos);

    if (changed.length > 0) {
      const minPos = rows.reduce((min, r) => (r.position < min ? r.position : min), 0);
      changed.forEach((item, idx) => {
        s.run(
          "UPDATE task_order SET position=? WHERE job_id=? AND bot_id=?",
          minPos - 1 - idx,
          item.jobId,
          p.botId,
        );
      });
      for (const item of changed) {
        s.run(
          "UPDATE task_order SET position=? WHERE job_id=? AND bot_id=?",
          item.newPos,
          item.jobId,
          p.botId,
        );
      }
    }

    s.run(
      `INSERT INTO task_order_revisions(bot_id, revision) VALUES(?, 1)
       ON CONFLICT(bot_id) DO UPDATE SET revision = revision + 1`,
      p.botId,
    );
    const nextRevision = readRevision(s, p.botId);
    s.event("bot", p.botId, "task_order", e.clock());
    return { revision: nextRevision };
  });
}

export function trackPage(
  e: BotEngine,
  p: TrackPageInput,
): { jobs: ReturnType<typeof jobs>; revision: number; afterId: string | null } {
  const { s } = e;
  need(protocolUUID(p.botId), invalid);
  const limit = p.limit ?? 32;
  need(Number.isSafeInteger(limit) && limit > 0 && limit <= 64, invalid);
  need(!(p.afterId !== undefined && p.anchorId !== undefined), invalid);
  if (p.afterId !== undefined) need(protocolUUID(p.afterId), invalid);
  if (p.anchorId !== undefined) need(protocolUUID(p.anchorId), invalid);
  if (p.revision !== undefined) need(Number.isSafeInteger(p.revision) && p.revision >= 0, invalid);

  botFor(s, p.botId);
  const revision = readRevision(s, p.botId);
  if (p.revision !== undefined) need(p.revision === revision, stale);

  const where: string[] = ["o.bot_id = ?", leaderPredicate];
  const args: (string | number)[] = [p.botId];

  if (p.afterId !== undefined) {
    const cursor = resolveLeader(s, p.botId, p.afterId);
    where.push("(o.position > ? OR (o.position = ? AND o.job_id > ?))");
    args.push(cursor.position, cursor.position, cursor.job_id);
  } else if (p.anchorId !== undefined) {
    const anchor = resolveLeader(s, p.botId, p.anchorId);
    where.push("(o.position > ? OR (o.position = ? AND o.job_id >= ?))");
    args.push(anchor.position, anchor.position, anchor.job_id);
  }

  const leaders = s.all<OrderRow>(
    `${orderSelect} WHERE ${where.join(" AND ")} ORDER BY o.position ASC, o.job_id ASC LIMIT ?`,
    ...args,
    limit + 1,
  );

  if (leaders.length === 0) {
    return { jobs: [], revision, afterId: null };
  }

  const harnessRootIds = leaders.filter(isHarness).map((r) => r.job_id);
  const childrenByRoot = new Map<string, OrderRow[]>();
  if (harnessRootIds.length > 0) {
    const children = s.all<OrderRow>(
      `${orderSelect}
       WHERE o.bot_id = ?
         AND json_type(j.scope_json, '$.harness') IS NOT NULL
         AND json_type(j.scope_json, '$.harness') != 'null'
         AND o.job_id != j.root_job_id
         AND j.root_job_id IN (SELECT value FROM json_each(?))
       ORDER BY o.position ASC, o.job_id ASC`,
      p.botId,
      JSON.stringify(harnessRootIds),
    );
    for (const child of children) {
      const list = childrenByRoot.get(child.root_job_id);
      if (list) list.push(child);
      else childrenByRoot.set(child.root_job_id, [child]);
    }
  }

  let hasMore = false;
  const selected: OrderRow[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < leaders.length; i++) {
    const leader = leaders[i]!;
    const group: OrderRow[] = [];
    if (!seen.has(leader.job_id)) group.push(leader);
    for (const child of childrenByRoot.get(leader.job_id) ?? []) {
      if (!seen.has(child.job_id)) group.push(child);
    }
    if (group.length === 0) continue;
    if (selected.length > 0 && selected.length + group.length > limit) {
      hasMore = true;
      break;
    }
    for (const row of group) {
      seen.add(row.job_id);
      selected.push(row);
    }
    if (selected.length >= limit && i + 1 < leaders.length) {
      hasMore = true;
      break;
    }
  }

  const selectedIds = selected.map((r) => r.job_id);
  if (selectedIds.length === 0) {
    return { jobs: [], revision, afterId: null };
  }

  const fetched = jobs(
    s,
    "WHERE j.job_id IN (SELECT value FROM json_each(?))",
    JSON.stringify(selectedIds),
  );
  const viewById = new Map(fetched.map((j) => [j.id, j]));
  const orderedViews = selectedIds.flatMap((id) => {
    const view = viewById.get(id);
    return view ? [view] : [];
  });

  return {
    jobs: orderedViews,
    revision,
    afterId: hasMore ? (orderedViews.at(-1)?.id ?? null) : null,
  };
}

export function searchTasks(e: BotEngine, query: string): TaskSearchHit[] {
  need(typeof query === "string" && query.length <= 512, invalid);
  const q = query.trim();
  if (!q) return [];

  const number = /^#?t-(\d+)$/iu.exec(q)?.[1];
  return e.s.all<TaskSearchHit>(
    `WITH hits AS (
       SELECT j.job_id, j.root_job_id, n.number, json_extract(j.scope_json,'$.harness') trial
       FROM job_runs j JOIN task_numbers n USING(job_id) JOIN bots b USING(bot_id)
       WHERE n.number=? OR instr(lower(printf('#T-%03d',n.number)),lower(?))
         OR instr(lower(j.title),lower(?)) OR instr(lower(b.display_name),lower(?))
       ORDER BY n.number DESC LIMIT 32
     ), members AS (
       SELECT job_id, number FROM hits UNION ALL
       SELECT j.job_id, h.number FROM hits h JOIN job_runs j ON j.root_job_id=h.root_job_id
         AND json_extract(j.scope_json,'$.harness')=h.trial WHERE h.trial IS NOT NULL
     )
     SELECT j.job_id id, j.bot_id botId,printf('#T-%03d',n.number) shortId, j.title name, j.status,
       json_extract(j.scope_json,'$.harness') trialId, json_extract(j.scope_json,'$.role') variant,
       json_extract(j.scope_json,'$.round') trialRound
     FROM (SELECT job_id,max(number) rank FROM members GROUP BY job_id) m
     JOIN job_runs j USING(job_id) JOIN task_numbers n USING(job_id)
     ORDER BY m.rank DESC,n.number`,
    number ?? null,
    q,
    q,
    q,
  );
}
