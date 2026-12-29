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
  latestJobId: string;
  roundNo: string;
  instruction: string;
  cardRevision: string;
};

type JobViewItem = ReturnType<typeof jobs>[number];

export type TrackCardView = Omit<JobViewItem, "status"> & {
  status: JobViewItem["status"] | "waiting";
  latestJobId: string;
  roundNo: string;
  instruction: string;
  cardRevision: string;
  cardKind?: string | undefined;
  cardVersion?: string | undefined;
};

type CardRow = {
  card_id: string;
  bot_id: string;
  label: string;
  instruction: string;
  card_revision: number;
  next_round: number;
  short_id: string;
  position: number;
  card_kind: string | null;
  card_version: number | null;
  latest_job_id: string | null;
  round_no: number | null;
  root_job_id: string | null;
  has_harness: number;
  role: string | null;
  provider_id: string;
  model_id: string;
  autonomy_tier: string;
  bot_created_at: number;
  bot_updated_at: number;
};

const cardSelect = `
  SELECT
    c.card_id,
    c.bot_id,
    c.label,
    c.instruction,
    c.revision AS card_revision,
    c.next_round,
    c.short_id,
    c.position,
    d.kind AS card_kind,
    d.card_version AS card_version,
    a.job_id AS latest_job_id,
    a.round_no AS round_no,
    j.root_job_id AS root_job_id,
    CASE
      WHEN j.job_id IS NOT NULL
        AND json_type(j.scope_json, '$.harness') IS NOT NULL
        AND json_type(j.scope_json, '$.harness') != 'null'
      THEN 1 ELSE 0
    END AS has_harness,
    json_extract(j.scope_json, '$.role') AS role,
    b.provider_id,
    b.model_id,
    b.autonomy_tier,
    b.created_at AS bot_created_at,
    b.updated_at AS bot_updated_at
  FROM task_cards c
  JOIN bots b ON b.bot_id = c.bot_id
  LEFT JOIN draft_cards d ON d.card_id = c.card_id
  LEFT JOIN card_attempts a ON a.job_id = (
    SELECT la.job_id
    FROM card_attempts la
    WHERE la.card_id = c.card_id
    ORDER BY la.round_no DESC, la.attempt_no DESC
    LIMIT 1
  )
  LEFT JOIN job_runs j ON j.job_id = a.job_id
`;

const leaderPredicate = `
  NOT (
    j.job_id IS NOT NULL
    AND json_type(j.scope_json, '$.harness') IS NOT NULL
    AND json_type(j.scope_json, '$.harness') != 'null'
    AND (
      j.job_id != j.root_job_id
      OR (json_extract(j.scope_json, '$.role') IS NOT NULL AND json_extract(j.scope_json, '$.role') != 'coordinator')
    )
    AND EXISTS (
      SELECT 1
      FROM card_attempts pa
      JOIN task_cards pc ON pc.card_id = pa.card_id
      WHERE pa.job_id = j.root_job_id
        AND pc.bot_id = c.bot_id
        AND pc.card_id != c.card_id
    )
  )
`;

type MoveCardRow = {
  card_id: string;
  position: number;
  latest_job_id: string | null;
  root_job_id: string | null;
  has_harness: number;
  role: string | null;
};

const moveCardSelect = `
  SELECT
    c.card_id,
    c.position,
    a.job_id AS latest_job_id,
    j.root_job_id AS root_job_id,
    CASE
      WHEN j.job_id IS NOT NULL
        AND json_type(j.scope_json, '$.harness') IS NOT NULL
        AND json_type(j.scope_json, '$.harness') != 'null'
      THEN 1 ELSE 0
    END AS has_harness,
    CASE
      WHEN j.job_id IS NOT NULL
        AND json_type(j.scope_json, '$.harness') IS NOT NULL
        AND json_type(j.scope_json, '$.harness') != 'null'
      THEN json_extract(j.scope_json, '$.role')
      ELSE NULL
    END AS role
  FROM task_cards c
  LEFT JOIN card_attempts a ON a.job_id = (
    SELECT la.job_id
    FROM card_attempts la
    WHERE la.card_id = c.card_id
    ORDER BY la.round_no DESC, la.attempt_no DESC
    LIMIT 1
  )
  LEFT JOIN job_runs j ON j.job_id = a.job_id
`;

function isHarness(row: Pick<MoveCardRow, "has_harness">): boolean {
  return row.has_harness === 1;
}

function isHarnessChild(row: MoveCardRow): boolean {
  return (
    isHarness(row) &&
    row.latest_job_id !== null &&
    (row.latest_job_id !== row.root_job_id || (row.role !== null && row.role !== "coordinator"))
  );
}

function readRevision(s: BotStore, botId: string): number {
  return (
    s.get<{ revision: number }>("SELECT revision FROM task_order_revisions WHERE bot_id=?", botId)
      ?.revision ?? 0
  );
}

function resolveCard(s: BotStore, botId: string, id: string): CardRow {
  const select = cardSelect;
  let row = s.get<CardRow>(`${select} WHERE c.card_id = ?`, id);
  if (!row) {
    const attempt = s.get<{ card_id: string }>(
      "SELECT card_id FROM card_attempts WHERE job_id = ?",
      id,
    );
    if (attempt) {
      row = s.get<CardRow>(`${select} WHERE c.card_id = ?`, attempt.card_id);
    }
  }
  need(row && row.bot_id === botId, stale);
  return row;
}

function resolveLeader(s: BotStore, botId: string, id: string): CardRow {
  const row = resolveCard(s, botId, id);
  if (isHarnessChild(row) && row.root_job_id && row.root_job_id !== row.latest_job_id) {
    const root = s.get<CardRow>(
      `${cardSelect}
       WHERE c.bot_id = ?
         AND EXISTS (
           SELECT 1
           FROM card_attempts pa
           WHERE pa.card_id = c.card_id AND pa.job_id = ?
         )`,
      botId,
      row.root_job_id,
    );
    if (root) return root;
  }
  return row;
}

function emptyCardView(row: CardRow): TrackCardView {
  return {
    id: row.card_id,
    botId: row.bot_id,
    thinking_level: null,
    depth: 0,
    provider: row.provider_id,
    shortId: row.short_id,
    previousId: null,
    message: null,
    connections: [],
    workspaceMode: "none",
    effective: row.autonomy_tier,
    threadId: "",
    skip_seven_day_archive: 0,
    createdAt: row.bot_created_at,
    updatedAt: row.bot_updated_at,
    routineId: null,
    trialId: null,
    trialRound: null,
    variant: null,
    artifact: null,
    sourceStatus: null,
    source: "desktop_chat",
    prompt: row.instruction,
    name: row.label,
    model: row.model_id,
    status: "waiting",
    reply: null,
    issue: null,
    actionId: null,
    actionKind: null,
    attempt: null,
    execution: null,
    receipt: null,
    providerThreadId: null,
    latestJobId: "",
    roundNo: "",
    instruction: row.instruction,
    cardRevision: String(row.card_revision),
    ...(row.card_kind !== null ? { cardKind: row.card_kind } : {}),
    ...(row.card_version !== null ? { cardVersion: String(row.card_version) } : {}),
  } as unknown as TrackCardView;
}

function resolveCardIdForBot(s: BotStore, botId: string, id: string): string | undefined {
  const direct = s.get<{ card_id: string }>(
    "SELECT card_id FROM task_cards WHERE card_id = ? AND bot_id = ?",
    id,
    botId,
  );
  if (direct) return direct.card_id;
  const attempt = s.get<{ card_id: string }>(
    `SELECT a.card_id
     FROM card_attempts a
     JOIN task_cards c ON c.card_id = a.card_id
     WHERE a.job_id = ? AND c.bot_id = ?`,
    id,
    botId,
  );
  return attempt?.card_id;
}

function syncTaskOrder(s: BotStore, botId: string, orderedCards: readonly MoveCardRow[]): void {
  const orderRows = s.all<{ job_id: string; position: number }>(
    "SELECT job_id, position FROM task_order WHERE bot_id = ? ORDER BY position ASC, job_id ASC",
    botId,
  );
  if (orderRows.length <= 1) return;

  const posByJobId = new Map(orderRows.map((r) => [r.job_id, r.position]));
  const hasIndirect = s.get(
    `SELECT 1 FROM task_order o
     LEFT JOIN card_attempts a ON a.job_id = o.job_id
     WHERE o.bot_id = ? AND (a.job_id IS NULL OR a.card_id != o.job_id)
     LIMIT 1`,
    botId,
  );

  const orderedJobIds: string[] = [];
  if (!hasIndirect) {
    for (const card of orderedCards) {
      if (posByJobId.has(card.card_id)) orderedJobIds.push(card.card_id);
    }
  } else {
    const jobsByCard = new Map<string, string[]>();
    const boundOrderJobs = s.all<{
      job_id: string;
      card_id: string;
      round_no: number;
      attempt_no: number;
    }>(
      `SELECT a.job_id, a.card_id, a.round_no, a.attempt_no
       FROM card_attempts a
       JOIN task_order o ON o.job_id = a.job_id
       WHERE o.bot_id = ?
       ORDER BY a.round_no ASC, a.attempt_no ASC, a.job_id ASC`,
      botId,
    );
    for (const row of boundOrderJobs) {
      const list = jobsByCard.get(row.card_id);
      if (list) list.push(row.job_id);
      else jobsByCard.set(row.card_id, [row.job_id]);
    }
    for (const card of orderedCards) {
      const list = jobsByCard.get(card.card_id);
      if (list) orderedJobIds.push(...list);
    }
  }
  if (orderedJobIds.length !== orderRows.length) return;

  const changed = orderedJobIds
    .map((jobId, idx) => ({
      jobId,
      oldPos: posByJobId.get(jobId)!,
      newPos: orderRows[idx]!.position,
    }))
    .filter((item) => item.oldPos !== item.newPos);

  if (changed.length === 0) return;

  const minPos = orderRows[0]!.position < 0 ? orderRows[0]!.position : 0;
  changed.forEach((item, idx) => {
    s.run(
      "UPDATE task_order SET position = ? WHERE job_id = ? AND bot_id = ?",
      minPos - 1 - idx,
      item.jobId,
      botId,
    );
  });
  for (const item of changed) {
    s.run(
      "UPDATE task_order SET position = ? WHERE job_id = ? AND bot_id = ?",
      item.newPos,
      item.jobId,
      botId,
    );
  }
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

    const targetCardId = resolveCardIdForBot(s, p.botId, p.jobId);
    need(targetCardId, invalid);
    const targetRow = s.get<MoveCardRow>(`${moveCardSelect} WHERE c.card_id = ?`, targetCardId);
    need(targetRow, invalid);
    need(!isHarnessChild(targetRow), invalid);

    let beforeCardId: string | null = null;
    if (p.beforeId !== null) {
      beforeCardId = resolveCardIdForBot(s, p.botId, p.beforeId) ?? null;
      if (!beforeCardId) {
        const other =
          s.get<{ bot_id: string }>("SELECT bot_id FROM task_cards WHERE card_id=?", p.beforeId) ??
          s.get<{ bot_id: string }>("SELECT bot_id FROM job_runs WHERE job_id=?", p.beforeId);
        need(!other, invalid);
        need(beforeCardId, stale);
      }
      need(beforeCardId !== targetCardId, invalid);
      const beforeRow = s.get<MoveCardRow>(`${moveCardSelect} WHERE c.card_id = ?`, beforeCardId);
      need(beforeRow, stale);
      need(!isHarnessChild(beforeRow), invalid);
    }

    const rows = s.all<MoveCardRow>(
      `${moveCardSelect} WHERE c.bot_id = ? ORDER BY c.position ASC, c.card_id ASC`,
      p.botId,
    );

    const rootCardIdByRootJobId = new Map<string, string>();
    for (const row of rows) {
      if (isHarness(row) && row.latest_job_id && row.latest_job_id === row.root_job_id) {
        rootCardIdByRootJobId.set(row.root_job_id, row.card_id);
      }
    }

    const groups: Array<{ key: string; members: MoveCardRow[] }> = [];
    const groupByKey = new Map<string, { key: string; members: MoveCardRow[] }>();
    const deferredChildren: Array<{ row: MoveCardRow; rootCardId: string }> = [];

    for (const row of rows) {
      const rootCardId =
        isHarnessChild(row) && row.root_job_id && row.root_job_id !== row.latest_job_id
          ? rootCardIdByRootJobId.get(row.root_job_id)
          : undefined;
      if (rootCardId) {
        deferredChildren.push({ row, rootCardId });
        continue;
      }
      const group = { key: row.card_id, members: [row] };
      groups.push(group);
      groupByKey.set(row.card_id, group);
    }

    for (const { row: child, rootCardId } of deferredChildren) {
      const group = groupByKey.get(rootCardId);
      if (group) {
        group.members.push(child);
      } else {
        const fallback = { key: child.card_id, members: [child] };
        groups.push(fallback);
        groupByKey.set(child.card_id, fallback);
      }
    }

    const fromIdx = groups.findIndex((g) => g.key === targetCardId);
    need(fromIdx >= 0, invalid);
    const [moving] = groups.splice(fromIdx, 1);
    need(moving, invalid);

    if (beforeCardId === null) {
      groups.push(moving);
    } else {
      const insertAt = groups.findIndex((g) => g.key === beforeCardId);
      need(insertAt >= 0, stale);
      groups.splice(insertAt, 0, moving);
    }

    const ordered = groups.flatMap((g) => g.members);
    const orderChanged = ordered.some((row, idx) => row.card_id !== rows[idx]?.card_id);
    if (!orderChanged) return { revision: currentRevision };

    const changed = ordered
      .map((row, idx) => ({
        cardId: row.card_id,
        oldPos: row.position,
        newPos: rows[idx]!.position,
      }))
      .filter((item) => item.oldPos !== item.newPos);

    if (changed.length > 0) {
      const minPos = rows[0]!.position < 0 ? rows[0]!.position : 0;
      changed.forEach((item, idx) => {
        s.run(
          "UPDATE task_cards SET position=? WHERE card_id=? AND bot_id=?",
          minPos - 1 - idx,
          item.cardId,
          p.botId,
        );
      });
      for (const item of changed) {
        s.run(
          "UPDATE task_cards SET position=? WHERE card_id=? AND bot_id=?",
          item.newPos,
          item.cardId,
          p.botId,
        );
      }
    }

    syncTaskOrder(s, p.botId, ordered);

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
): { jobs: TrackCardView[]; revision: number; afterId: string | null } {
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

  const where: string[] = ["c.bot_id = ?", leaderPredicate];
  const args: (string | number)[] = [p.botId];

  if (p.afterId !== undefined) {
    const cursor = resolveLeader(s, p.botId, p.afterId);
    where.push("(c.position > ? OR (c.position = ? AND c.card_id > ?))");
    args.push(cursor.position, cursor.position, cursor.card_id);
  } else if (p.anchorId !== undefined) {
    const anchor = resolveLeader(s, p.botId, p.anchorId);
    where.push("(c.position > ? OR (c.position = ? AND c.card_id >= ?))");
    args.push(anchor.position, anchor.position, anchor.card_id);
  }

  const select = cardSelect;
  const leaders = s.all<CardRow>(
    `${select} WHERE ${where.join(" AND ")} ORDER BY c.position ASC, c.card_id ASC LIMIT ?`,
    ...args,
    limit + 1,
  );

  if (leaders.length === 0) {
    return { jobs: [], revision, afterId: null };
  }

  const harnessRootJobIds = leaders
    .filter((r) => isHarness(r) && r.latest_job_id !== null)
    .map((r) => r.latest_job_id!);
  const childrenByRootJobId = new Map<string, CardRow[]>();
  if (harnessRootJobIds.length > 0) {
    const children = s.all<CardRow>(
      `${select}
       WHERE c.bot_id = ?
         AND j.job_id IS NOT NULL
         AND json_type(j.scope_json, '$.harness') IS NOT NULL
         AND json_type(j.scope_json, '$.harness') != 'null'
         AND j.job_id != j.root_job_id
         AND j.root_job_id IN (SELECT value FROM json_each(?))
       ORDER BY c.position ASC, c.card_id ASC`,
      p.botId,
      JSON.stringify(harnessRootJobIds),
    );
    for (const child of children) {
      if (!child.root_job_id) continue;
      const list = childrenByRootJobId.get(child.root_job_id);
      if (list) list.push(child);
      else childrenByRootJobId.set(child.root_job_id, [child]);
    }
  }

  let hasMore = false;
  const selected: CardRow[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < leaders.length; i++) {
    const leader = leaders[i]!;
    const group: CardRow[] = [];
    if (!seen.has(leader.card_id)) group.push(leader);
    if (leader.latest_job_id) {
      for (const child of childrenByRootJobId.get(leader.latest_job_id) ?? []) {
        if (!seen.has(child.card_id)) group.push(child);
      }
    }
    if (group.length === 0) continue;
    if (selected.length > 0 && selected.length + group.length > limit) {
      hasMore = true;
      break;
    }
    for (const row of group) {
      seen.add(row.card_id);
      selected.push(row);
    }
    if (selected.length >= limit && i + 1 < leaders.length) {
      hasMore = true;
      break;
    }
  }

  if (selected.length === 0) {
    return { jobs: [], revision, afterId: null };
  }

  const jobIds = selected.map((r) => r.latest_job_id).filter((id): id is string => id !== null);
  const viewById = new Map<string, JobViewItem>();
  if (jobIds.length > 0) {
    const fetched = jobs(
      s,
      "WHERE j.job_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(jobIds),
    );
    for (const view of fetched) {
      viewById.set(view.id, view);
    }
  }

  const orderedViews: TrackCardView[] = selected.flatMap((row) => {
    if (row.latest_job_id === null) {
      return [emptyCardView(row)];
    }
    const jobView = viewById.get(row.latest_job_id);
    if (!jobView) return [];
    return [
      {
        ...jobView,
        id: row.card_id,
        shortId: row.short_id,
        name: row.label !== "" ? row.label : jobView.name,
        latestJobId: row.latest_job_id,
        roundNo: row.round_no === null ? "" : String(row.round_no),
        instruction: row.instruction,
        cardRevision: String(row.card_revision),
        ...(row.card_kind !== null ? { cardKind: row.card_kind } : {}),
        ...(row.card_version !== null ? { cardVersion: String(row.card_version) } : {}),
      },
    ];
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

  const taskNumRaw = /^#?t-(\d+)$/iu.exec(q)?.[1];
  const parsedTaskNum = taskNumRaw !== undefined ? Number(taskNumRaw) : NaN;
  const taskNum = Number.isSafeInteger(parsedTaskNum) ? parsedTaskNum : null;

  const cardShortMatch = /^#?([sc])-(\d+)$/iu.exec(q);
  const parsedCardNum = cardShortMatch ? Number(cardShortMatch[2]!) : NaN;
  const cardShortExact =
    cardShortMatch && Number.isSafeInteger(parsedCardNum)
      ? `${cardShortMatch[1]!.toUpperCase()}-${String(parsedCardNum).padStart(3, "0")}`
      : null;

  return e.s.all<TaskSearchHit>(
    `WITH hits AS (
       SELECT
         c.card_id,
         c.position,
         COALESCE(n.number, 0) AS rank_num,
         j.root_job_id,
         CASE
           WHEN j.job_id IS NOT NULL THEN json_extract(j.scope_json, '$.harness')
           ELSE NULL
         END AS trial
       FROM task_cards c
       JOIN bots b ON b.bot_id = c.bot_id
       LEFT JOIN card_attempts a ON a.job_id = (
         SELECT la.job_id
         FROM card_attempts la
         WHERE la.card_id = c.card_id
         ORDER BY la.round_no DESC, la.attempt_no DESC
         LIMIT 1
       )
       LEFT JOIN job_runs j ON j.job_id = a.job_id
       LEFT JOIN task_numbers n ON n.job_id = a.job_id
       WHERE
         (? IS NOT NULL AND (
           n.number = ?
           OR EXISTS (
             SELECT 1
             FROM card_attempts ha
             JOIN task_numbers hn ON hn.job_id = ha.job_id
             WHERE ha.card_id = c.card_id AND hn.number = ?
           )
         ))
         OR (? IS NOT NULL AND lower(c.short_id) = lower(?))
         OR instr(lower(c.short_id), lower(?)) > 0
         OR (n.number IS NOT NULL AND instr(lower(printf('#T-%03d', n.number)), lower(?)) > 0)
         OR EXISTS (
           SELECT 1
           FROM card_attempts ha
           JOIN task_numbers hn ON hn.job_id = ha.job_id
           WHERE ha.card_id = c.card_id
             AND instr(lower(printf('#T-%03d', hn.number)), lower(?)) > 0
         )
         OR (c.label != '' AND instr(lower(c.label), lower(?)) > 0)
         OR (j.job_id IS NOT NULL AND instr(lower(j.title), lower(?)) > 0)
         OR instr(lower(b.display_name), lower(?)) > 0
       ORDER BY COALESCE(n.number, 0) DESC, c.position DESC
       LIMIT 32
     ),
     members AS (
       SELECT card_id, rank_num, position AS rank_pos FROM hits
       UNION ALL
       SELECT mc.card_id, h.rank_num, h.position AS rank_pos
       FROM hits h
       JOIN job_runs mj
         ON mj.root_job_id = h.root_job_id
        AND json_extract(mj.scope_json, '$.harness') = h.trial
       JOIN card_attempts ma ON ma.job_id = mj.job_id
       JOIN task_cards mc ON mc.card_id = ma.card_id
       WHERE h.trial IS NOT NULL
         AND ma.job_id = (
           SELECT la.job_id
           FROM card_attempts la
           WHERE la.card_id = mc.card_id
           ORDER BY la.round_no DESC, la.attempt_no DESC
           LIMIT 1
         )
     )
     SELECT
       c.card_id AS id,
       c.bot_id AS botId,
       c.short_id AS shortId,
       CASE WHEN c.label != '' THEN c.label ELSE COALESCE(j.title, '') END AS name,
       COALESCE(j.status, 'waiting') AS status,
       CASE WHEN j.job_id IS NOT NULL THEN json_extract(j.scope_json, '$.harness') ELSE NULL END AS trialId,
       CASE WHEN j.job_id IS NOT NULL THEN json_extract(j.scope_json, '$.role') ELSE NULL END AS variant,
       CASE WHEN j.job_id IS NOT NULL THEN json_extract(j.scope_json, '$.round') ELSE NULL END AS trialRound,
       COALESCE(a.job_id, '') AS latestJobId,
       CASE WHEN a.round_no IS NULL THEN '' ELSE CAST(a.round_no AS TEXT) END AS roundNo,
       c.instruction AS instruction,
       CAST(c.revision AS TEXT) AS cardRevision
     FROM (
       SELECT card_id, MAX(rank_num) AS rank_num, MAX(rank_pos) AS rank_pos
       FROM members
       GROUP BY card_id
     ) m
     JOIN task_cards c ON c.card_id = m.card_id
     LEFT JOIN card_attempts a ON a.job_id = (
       SELECT la.job_id
       FROM card_attempts la
       WHERE la.card_id = c.card_id
       ORDER BY la.round_no DESC, la.attempt_no DESC
       LIMIT 1
     )
     LEFT JOIN job_runs j ON j.job_id = a.job_id
     ORDER BY m.rank_num DESC, m.rank_pos DESC, c.position ASC, c.card_id ASC`,
    taskNum,
    taskNum,
    taskNum,
    cardShortExact,
    cardShortExact,
    q,
    q,
    q,
    q,
    q,
    q,
  );
}
