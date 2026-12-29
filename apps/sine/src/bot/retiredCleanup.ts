import { NodeCrypto, NodeFS, NodePath } from "./platform.ts";
import { hasAttachmentTable } from "./attachments.ts";
import {
  hash,
  invalid,
  localError,
  need,
  protocolUUID,
  sameDigest,
  SHA256,
  stale,
  unavailable,
  unsafe,
} from "./guards.ts";
import {
  destroyQuarantinedFile,
  inspectQuarantineBaseDevice,
  inspectQuarantinedBlob,
  isStrictWithin,
  lstatIfExists,
  MAX_QUARANTINE_FILE_BYTES,
  pinOwnedDir,
  pinPrivateDir,
  quarantineFile,
  reconcileQuarantinedFile,
  restoreQuarantinedFile,
  samePin,
  serializeMeta,
  validateRelativeCleanupPath,
  hashVerifiedRegularFile,
  type FilePin,
  type SerializedFilePin,
} from "./quarantine.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { BotStore } from "./store.ts";

export const cleanupSchema = `
CREATE TABLE IF NOT EXISTS removed_bots (
  bot_id     TEXT PRIMARY KEY REFERENCES bots(bot_id),
  removed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cleanup_plans (
  plan_id         TEXT PRIMARY KEY,
  bot_id          TEXT NOT NULL REFERENCES bots(bot_id),
  phase           TEXT NOT NULL CHECK (phase IN ('quarantine', 'destroy')),
  digest          TEXT NOT NULL CHECK (length(digest) = 64),
  auth_generation INTEGER NOT NULL,
  selected_json   TEXT NOT NULL CHECK (json_valid(selected_json) AND json_type(selected_json) = 'array'),
  state           TEXT NOT NULL CHECK (state IN ('active', 'completed', 'partial', 'blocked', 'needs_reconcile')),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cleanup_plans_bot ON cleanup_plans(bot_id, created_at DESC);

CREATE TABLE IF NOT EXISTS cleanup_items (
  plan_id       TEXT NOT NULL REFERENCES cleanup_plans(plan_id) ON DELETE CASCADE,
  item_id       TEXT NOT NULL,
  bot_id        TEXT NOT NULL REFERENCES bots(bot_id),
  kind          TEXT NOT NULL CHECK (kind IN (
                  'job', 'file', 'routine', 'skill', 'trial', 'handoff',
                  'task_link', 'card_edge', 'form', 'receipt_evidence',
                  'project', 'attachment', 'runlog', 'shared_dep'
                )),
  target_ref    TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN (
                  'exclusive_optional', 'shared_disconnect', 'unresolved_dep',
                  'retain_evidence', 'backup_review'
                )),
  meta_json     TEXT NOT NULL CHECK (json_valid(meta_json)),
  state         TEXT NOT NULL CHECK (state IN (
                  'planned', 'quarantining', 'quarantined', 'restored',
                  'destroying', 'destroyed', 'deleted', 'retained',
                  'blocked', 'needs_reconcile'
                )),
  reason        TEXT NOT NULL DEFAULT '',
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (plan_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_cleanup_items_bot_state ON cleanup_items(bot_id, state);
CREATE INDEX IF NOT EXISTS idx_cleanup_items_target ON cleanup_items(bot_id, kind, target_ref);

CREATE TABLE IF NOT EXISTS cleanup_locks (
  bot_id     TEXT PRIMARY KEY REFERENCES bots(bot_id),
  plan_id    TEXT NOT NULL REFERENCES cleanup_plans(plan_id),
  locked_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cleanup_receipt_tombstones (
  action_id         TEXT PRIMARY KEY,
  bot_id            TEXT NOT NULL REFERENCES bots(bot_id),
  job_id            TEXT NOT NULL,
  external_idem_key TEXT NOT NULL UNIQUE,
  payload_sha256    TEXT NOT NULL,
  receipt_sha256    TEXT,
  status            TEXT NOT NULL,
  recorded_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cleanup_tombstones_bot ON cleanup_receipt_tombstones(bot_id);
`;

export type CleanupPlanItem = {
  id: string;
  label: string;
  blocked: string;
};

export type CleanupPlan = {
  digest: string;
  items: CleanupPlanItem[];
};

export type CleanupExecutionItem = {
  id: string;
  state: string;
  reason: string;
};

export type CleanupExecutionReport = {
  planId: string;
  phase: "quarantine" | "destroy" | "reconcile";
  processed: CleanupExecutionItem[];
  retained: CleanupExecutionItem[];
  blocked: CleanupExecutionItem[];
  needsReconcile: CleanupExecutionItem[];
};

export type RestoreResult = {
  itemId: string;
  state: "restored";
  pin: SerializedFilePin;
};

type CleanupCategory =
  | "exclusive_optional"
  | "shared_disconnect"
  | "unresolved_dep"
  | "retain_evidence"
  | "backup_review";

type CleanupItemKind =
  | "job"
  | "file"
  | "routine"
  | "skill"
  | "trial"
  | "handoff"
  | "task_link"
  | "card_edge"
  | "form"
  | "receipt_evidence"
  | "project"
  | "attachment"
  | "runlog"
  | "shared_dep";

type BotRow = {
  bot_id: string;
  provider_id: string;
  model_id: string;
  status: string;
  auto_trigger_enabled: number;
  evo_enabled: number;
  auth_generation: number;
  vault_dir_rel: string;
  vault_identity: string | null;
  slug: string;
  display_name: string;
  removed_at: number;
};

type JobRow = {
  job_id: string;
  bot_id: string;
  routine_id: string | null;
  parent_job_id: string | null;
  root_job_id: string;
  status: string;
  workspace_path: string | null;
  workspace_pin: string | null;
  scope_json: string;
  artifacts_json: string;
  checkpoint_json: string | null;
  summary_md: string | null;
  auth_generation: number;
  updated_at: number;
  created_at: number;
};

type FileMeta = {
  vaultRoot: string;
  vaultPin: FilePin;
  relativePath: string;
  pin: SerializedFilePin;
  sourcePlanId?: string;
  sourceItemId?: string;
};

type SnapshotEntry = {
  id: string;
  kind: CleanupItemKind;
  category: CleanupCategory;
  targetRef: string;
  label: string;
  blocked: string;
  fingerprint: Record<string, string | number | boolean | null>;
  fileMeta?: FileMeta;
};

type CleanupSnapshot = {
  bot: BotRow;
  digest: string;
  entries: SnapshotEntry[];
  nonTargetCounts: NonTargetCounts;
};

type NonTargetCounts = {
  bots: number;
  jobs: number;
  cards: number;
  actions: number;
  tickets: number;
  links: number;
  handoffs: number;
};

const MAX_DIR_ENTRIES = 256;
const TERMINAL_JOB_STATUSES = new Set(["completed", "cancelled", "failed", "expired"]);
const ACTIVE_ACTION_STATUSES = new Set(["executing", "outcome_unknown", "pending_exec"]);
const PLAN_DOMAIN = "sine-retired-cleanup-v1";
const DESTROY_DOMAIN = "sine-retired-destroy-v1";
const VAULT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/u;
const RUNLOG_NAME = "RUNLOG.md";

function hasTable(s: BotStore, name: string): boolean {
  return Boolean(s.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?", name));
}

function assertCleanupTables(s: BotStore): void {
  for (const name of [
    "removed_bots",
    "cleanup_plans",
    "cleanup_items",
    "cleanup_locks",
    "cleanup_receipt_tombstones",
  ]) {
    need(hasTable(s, name), unavailable);
  }
}

function parsePinString(pin: string): FilePin | null {
  const match = /^([0-9]+)-([0-9]+)$/u.exec(pin);
  if (!match) return null;
  return { dev: BigInt(match[1]!), ino: BigInt(match[2]!) };
}

function formatPin(pin: FilePin): string {
  return `${pin.dev}-${pin.ino}`;
}

function requireRemovedGeminiBot(s: BotStore, botId: string): BotRow {
  need(protocolUUID(botId), invalid);
  assertCleanupTables(s);
  const row = s.get<BotRow>(
    `SELECT b.bot_id, b.provider_id, b.model_id, b.status,
            b.auto_trigger_enabled, b.evo_enabled, b.auth_generation,
            b.vault_dir_rel, b.vault_identity, b.slug, b.display_name,
            r.removed_at
     FROM bots b
     JOIN removed_bots r ON r.bot_id = b.bot_id
     WHERE b.bot_id = ?`,
    botId,
  );
  need(row !== undefined, stale);
  need(row.provider_id === "gemini", invalid);
  need(Number.isSafeInteger(row.removed_at) && row.removed_at >= 0, stale);
  need(row.status === "archived" && row.auto_trigger_enabled === 0 && row.evo_enabled === 0, stale);
  const enabledRoutine = s.get<{ n: number }>(
    "SELECT count(*) n FROM bot_routines WHERE bot_id=? AND enabled=1",
    botId,
  );
  need((enabledRoutine?.n ?? 0) === 0, stale);
  return row;
}

function nonTargetCounts(s: BotStore, botId: string): NonTargetCounts {
  return {
    bots: s.get<{ n: number }>("SELECT count(*) n FROM bots WHERE bot_id<>?", botId)?.n ?? 0,
    jobs: s.get<{ n: number }>("SELECT count(*) n FROM job_runs WHERE bot_id<>?", botId)?.n ?? 0,
    cards: s.get<{ n: number }>("SELECT count(*) n FROM task_cards WHERE bot_id<>?", botId)?.n ?? 0,
    actions:
      s.get<{ n: number }>("SELECT count(*) n FROM action_executions WHERE bot_id<>?", botId)?.n ??
      0,
    tickets:
      s.get<{ n: number }>("SELECT count(*) n FROM approval_tickets WHERE bot_id<>?", botId)?.n ??
      0,
    links:
      s.get<{ n: number }>(
        `SELECT count(*) n FROM task_links l
         JOIN job_runs u ON u.job_id=l.upstream
         JOIN job_runs d ON d.job_id=l.downstream
         WHERE u.bot_id<>? AND d.bot_id<>?`,
        botId,
        botId,
      )?.n ?? 0,
    handoffs:
      s.get<{ n: number }>(
        "SELECT count(*) n FROM handoff_edges WHERE from_bot_id<>? AND to_bot_id<>?",
        botId,
        botId,
      )?.n ?? 0,
  };
}

function sameCounts(a: NonTargetCounts, b: NonTargetCounts): boolean {
  return (
    a.bots === b.bots &&
    a.jobs === b.jobs &&
    a.cards === b.cards &&
    a.actions === b.actions &&
    a.tickets === b.tickets &&
    a.links === b.links &&
    a.handoffs === b.handoffs
  );
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalStringify).join(",") + "]";
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return (
    "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalStringify(record[k])).join(",") + "}"
  );
}

function readFormEvidenceTexts(s: BotStore): string[] {
  if (!hasTable(s, "form_evidence")) return [];
  const rows = s.all<Record<string, unknown>>("SELECT * FROM form_evidence");
  const texts: string[] = [];
  for (const row of rows) {
    for (const val of Object.values(row)) {
      if (typeof val === "string") texts.push(val);
    }
  }
  return texts;
}

function resolveVaultReadOnly(
  s: BotStore,
  bot: BotRow,
): { path: string | null; pin: FilePin | null; blocker: string } {
  if (!VAULT_NAME_RE.test(bot.vault_dir_rel)) {
    return { path: null, pin: null, blocker: "专属目录名无效，已阻断扫描" };
  }
  const folder = hasTable(s, "bot_folders")
    ? s.get<{ parent: string }>("SELECT parent FROM bot_folders WHERE bot_id=?", bot.bot_id)
    : undefined;
  const parent = folder?.parent ?? s.root;
  try {
    const parentPin = pinOwnedDir(parent);
    void parentPin;
  } catch {
    return { path: null, pin: null, blocker: "专属目录父路径异常，已阻断扫描" };
  }
  const vaultPath = NodePath.join(parent, bot.vault_dir_rel);
  if (!isStrictWithin(parent, vaultPath)) {
    return { path: null, pin: null, blocker: "专属目录超出允许范围，已阻断扫描" };
  }
  const st = lstatIfExists(vaultPath);
  if (st === null) {
    return { path: null, pin: null, blocker: "" };
  }
  let pin: FilePin;
  try {
    pin = pinPrivateDir(vaultPath);
  } catch {
    return { path: vaultPath, pin: null, blocker: "专属目录身份或权限异常，已阻断扫描" };
  }
  if (bot.vault_identity && formatPin(pin) !== bot.vault_identity) {
    return { path: vaultPath, pin: null, blocker: "专属目录身份与记录不符，已阻断扫描" };
  }
  const sharedBot = hasTable(s, "bot_folders")
    ? s.get<{ bot_id: string }>(
        `SELECT b.bot_id FROM bots b
         LEFT JOIN bot_folders f ON f.bot_id=b.bot_id
         WHERE b.bot_id<>? AND lower(b.vault_dir_rel)=lower(?) AND coalesce(f.parent,?)=?
         LIMIT 1`,
        bot.bot_id,
        bot.vault_dir_rel,
        s.root,
        parent,
      )
    : s.get<{ bot_id: string }>(
        "SELECT bot_id FROM bots WHERE bot_id<>? AND lower(vault_dir_rel)=lower(?) LIMIT 1",
        bot.bot_id,
        bot.vault_dir_rel,
      );
  if (sharedBot) {
    return { path: vaultPath, pin: null, blocker: "专属目录与其他 Bot 冲突，禁止扫描" };
  }
  const otherJobInVault = s.get<{ job_id: string }>(
    "SELECT job_id FROM job_runs WHERE bot_id<>? AND (workspace_path=? OR workspace_path LIKE ? ESCAPE '\\') LIMIT 1",
    bot.bot_id,
    vaultPath,
    vaultPath.replace(/[\\%_]/g, "\\$&") + NodePath.sep + "%",
  );
  if (otherJobInVault) {
    return { path: vaultPath, pin: null, blocker: "专属目录被其他 Bot 任务引用，禁止扫描" };
  }
  return { path: vaultPath, pin, blocker: "" };
}

function collectJobBlockers(
  s: BotStore,
  bot: BotRow,
  job: JobRow,
  allBotJobIds: ReadonlySet<string>,
  otherJobs: readonly JobRow[],
  trials: readonly {
    trial_id: string;
    root_job_id: string;
    ref_job_id: string | null;
    candidate_ids_json: string;
    bot_id: string;
  }[],
  skills: readonly {
    skill_id: string;
    bot_id: string | null;
    created_from_job_id: string | null;
  }[],
  evidenceTexts: readonly string[],
  hasAttachments: boolean,
  hasProjectTables: boolean,
  hasFormTables: boolean,
  hasCardTables: boolean,
): { reason: string; category: CleanupCategory } {
  if (!TERMINAL_JOB_STATUSES.has(job.status)) {
    return { reason: "任务尚未终结，禁止清理", category: "unresolved_dep" };
  }
  const actions = s.all<{
    action_id: string;
    status: string;
    receipt_json: string | null;
  }>("SELECT action_id, status, receipt_json FROM action_executions WHERE job_id=?", job.job_id);
  if (actions.some((a) => a.status === "executing" || a.status === "outcome_unknown")) {
    return { reason: "存在未核对或执行中的外部动作", category: "unresolved_dep" };
  }
  if (actions.some((a) => ACTIVE_ACTION_STATUSES.has(a.status))) {
    return { reason: "存在待执行动作，禁止清理", category: "unresolved_dep" };
  }
  if (actions.length > 0) {
    return { reason: "保留动作回执与防重依据", category: "retain_evidence" };
  }

  const tickets = s.all<{ status: string; decided_via: string | null }>(
    "SELECT status, decided_via FROM approval_tickets WHERE job_id=?",
    job.job_id,
  );
  if (
    tickets.some(
      (t) =>
        t.status === "pending" ||
        t.status === "approved" ||
        t.status === "modified" ||
        t.status === "conflict",
    )
  ) {
    return { reason: "保留审批授权记录", category: "retain_evidence" };
  }

  if (s.get("SELECT 1 FROM runlog_entries WHERE job_id=?", job.job_id)) {
    return { reason: "保留运行日志证据", category: "retain_evidence" };
  }

  if (hasAttachments && s.get("SELECT 1 FROM job_attachments WHERE job_id=?", job.job_id)) {
    return { reason: "存在关联附件，暂缓清理", category: "retain_evidence" };
  }

  const crossHandoff = s.get<{ from_bot_id: string; to_bot_id: string }>(
    `SELECT from_bot_id, to_bot_id FROM handoff_edges
     WHERE (from_job_id=? OR to_job_id=?) AND (from_bot_id<>? OR to_bot_id<>?) LIMIT 1`,
    job.job_id,
    job.job_id,
    bot.bot_id,
    bot.bot_id,
  );
  if (crossHandoff) {
    return { reason: "存在跨 Bot 委派记录，禁止清理", category: "shared_disconnect" };
  }
  if (
    s.get(
      "SELECT 1 FROM handoff_edges WHERE from_job_id=? OR to_job_id=? LIMIT 1",
      job.job_id,
      job.job_id,
    )
  ) {
    return { reason: "存在委派关联记录，禁止直接删除", category: "unresolved_dep" };
  }

  const crossLink = s.get<{ upstream: string; downstream: string }>(
    `SELECT l.upstream, l.downstream FROM task_links l
     JOIN job_runs u ON u.job_id=l.upstream
     JOIN job_runs d ON d.job_id=l.downstream
     WHERE (l.upstream=? OR l.downstream=?) AND (u.bot_id<>? OR d.bot_id<>?) LIMIT 1`,
    job.job_id,
    job.job_id,
    bot.bot_id,
    bot.bot_id,
  );
  if (crossLink) {
    return { reason: "存在跨 Bot 任务连线，禁止清理", category: "shared_disconnect" };
  }
  if (
    s.get(
      "SELECT 1 FROM task_links WHERE upstream=? OR downstream=? LIMIT 1",
      job.job_id,
      job.job_id,
    )
  ) {
    return { reason: "存在未解除的任务引用连线", category: "unresolved_dep" };
  }

  if (
    s.get(
      "SELECT 1 FROM job_runs WHERE (parent_job_id=? OR (root_job_id=? AND job_id<>?)) LIMIT 1",
      job.job_id,
      job.job_id,
      job.job_id,
    )
  ) {
    return { reason: "存在子任务或根任务依赖", category: "unresolved_dep" };
  }
  if (job.parent_job_id && !allBotJobIds.has(job.parent_job_id)) {
    return { reason: "父任务属于其他 Bot，禁止清理", category: "shared_disconnect" };
  }

  if (s.get("SELECT 1 FROM task_numbers WHERE previous_id=? LIMIT 1", job.job_id)) {
    return { reason: "被任务链 previous_id 引用", category: "unresolved_dep" };
  }

  if (hasCardTables) {
    const attempts = s.all<{ card_id: string }>(
      "SELECT card_id FROM card_attempts WHERE job_id=?",
      job.job_id,
    );
    for (const att of attempts) {
      if (
        s.get(
          "SELECT 1 FROM card_attempts WHERE card_id=? AND job_id<>? LIMIT 1",
          att.card_id,
          job.job_id,
        )
      ) {
        return { reason: "任务卡存在其他尝试记录", category: "unresolved_dep" };
      }
      if (
        s.get(
          "SELECT 1 FROM card_edges WHERE source_id=? OR target_id=? LIMIT 1",
          att.card_id,
          att.card_id,
        )
      ) {
        return { reason: "任务卡存在触发边关联", category: "shared_disconnect" };
      }
      if (
        hasFormTables &&
        s.get("SELECT 1 FROM card_leases WHERE card_id=? LIMIT 1", att.card_id)
      ) {
        return { reason: "任务卡存在活动租约", category: "unresolved_dep" };
      }
      if (
        hasFormTables &&
        s.get("SELECT 1 FROM form_deliveries WHERE target_id=? LIMIT 1", att.card_id)
      ) {
        return { reason: "任务卡存在表单投递历史", category: "retain_evidence" };
      }
    }
    if (
      s.get(
        "SELECT 1 FROM card_edges WHERE source_id=? OR target_id=? LIMIT 1",
        job.job_id,
        job.job_id,
      )
    ) {
      return { reason: "任务卡存在触发边关联", category: "shared_disconnect" };
    }
  }

  if (hasFormTables) {
    if (
      s.get("SELECT 1 FROM card_leases WHERE job_id=? LIMIT 1", job.job_id) ||
      s.get(
        "SELECT 1 FROM form_submissions WHERE origin=? OR parent_id=? LIMIT 1",
        job.job_id,
        job.job_id,
      ) ||
      s.get(
        "SELECT 1 FROM form_retries WHERE previous_id=? OR job_id=? LIMIT 1",
        job.job_id,
        job.job_id,
      ) ||
      s.get("SELECT 1 FROM form_outbox WHERE job_id=? LIMIT 1", job.job_id)
    ) {
      return { reason: "存在表单投递或重试记录", category: "retain_evidence" };
    }
  }

  if (hasProjectTables) {
    if (
      s.get("SELECT 1 FROM project_runs WHERE root=? LIMIT 1", job.job_id) ||
      s.get("SELECT 1 FROM project_steps WHERE job=? LIMIT 1", job.job_id) ||
      s.get("SELECT 1 FROM project_inputs WHERE source=? LIMIT 1", job.job_id) ||
      s.get("SELECT 1 FROM project_findings WHERE review=? LIMIT 1", job.job_id)
    ) {
      return { reason: "存在项目流程历史依赖", category: "retain_evidence" };
    }
  }

  if (
    trials.some(
      (t) =>
        t.root_job_id === job.job_id ||
        t.ref_job_id === job.job_id ||
        t.candidate_ids_json.includes(job.job_id),
    )
  ) {
    return { reason: "存在试验记录引用", category: "retain_evidence" };
  }

  if (skills.some((sk) => sk.created_from_job_id === job.job_id)) {
    return { reason: "被技能来源记录引用", category: "unresolved_dep" };
  }

  for (const other of otherJobs) {
    if (other.job_id === job.job_id) continue;
    if (
      other.scope_json.includes(job.job_id) ||
      other.artifacts_json.includes(job.job_id) ||
      (other.checkpoint_json?.includes(job.job_id) ?? false)
    ) {
      return {
        reason:
          other.bot_id === bot.bot_id ? "被其他任务的 JSON 引用" : "被其他 Bot 任务的 JSON 引用",
        category: other.bot_id === bot.bot_id ? "unresolved_dep" : "shared_disconnect",
      };
    }
  }

  if (evidenceTexts.some((txt) => txt.includes(job.job_id))) {
    return { reason: "被表单证据引用", category: "retain_evidence" };
  }

  return { reason: "", category: "exclusive_optional" };
}

function buildFileBlocker(
  s: BotStore,
  bot: BotRow,
  relativePath: string,
  fullPath: string,
  globalFileBlocker: string,
  jobContextBlocker: string,
  otherJobs: readonly JobRow[],
  allSkills: readonly { skill_id: string; bot_id: string | null; file_path_rel: string }[],
  quarantineDev: bigint | null,
  dev: bigint,
): { blocked: string; category: CleanupCategory } {
  if (globalFileBlocker) {
    return { blocked: globalFileBlocker, category: "unresolved_dep" };
  }
  if (relativePath === RUNLOG_NAME) {
    return { blocked: "保留运行日志证据", category: "retain_evidence" };
  }
  if (quarantineDev === null || dev !== quarantineDev) {
    return { blocked: "跨卷文件，拒绝隔离移动", category: "unresolved_dep" };
  }
  if (jobContextBlocker) {
    return { blocked: jobContextBlocker, category: "unresolved_dep" };
  }
  if (
    allSkills.some(
      (sk) =>
        sk.file_path_rel === relativePath ||
        sk.file_path_rel === fullPath ||
        (sk.bot_id !== bot.bot_id && sk.file_path_rel.includes(fullPath)),
    )
  ) {
    return { blocked: "被技能记录引用，禁止清理", category: "unresolved_dep" };
  }
  for (const other of otherJobs) {
    if (other.bot_id === bot.bot_id) continue;
    if (
      other.workspace_path === fullPath ||
      (other.workspace_path !== null && other.workspace_path.startsWith(fullPath + NodePath.sep)) ||
      other.artifacts_json.includes(fullPath) ||
      other.scope_json.includes(fullPath)
    ) {
      return { blocked: "被其他 Bot 引用，禁止清理", category: "shared_disconnect" };
    }
  }
  return { blocked: "", category: "exclusive_optional" };
}

function buildCleanupSnapshot(e: BotEngine, botId: string): CleanupSnapshot {
  const { s } = e;
  const bot = requireRemovedGeminiBot(s, botId);
  const entries: SnapshotEntry[] = [];
  const counts = nonTargetCounts(s, botId);

  const botJobs = s.all<JobRow>("SELECT * FROM job_runs WHERE bot_id=? ORDER BY job_id ASC", botId);
  const allBotJobIds = new Set(botJobs.map((j) => j.job_id));
  const otherJobs = s.all<JobRow>(
    "SELECT job_id, bot_id, workspace_path, scope_json, artifacts_json, checkpoint_json FROM job_runs WHERE bot_id<>? ORDER BY job_id ASC",
    botId,
  );
  const allComparableJobs: JobRow[] = [...botJobs, ...otherJobs];
  const allTrials = s.all<{
    trial_id: string;
    root_job_id: string;
    ref_job_id: string | null;
    candidate_ids_json: string;
    bot_id: string;
  }>(
    "SELECT trial_id, root_job_id, ref_job_id, candidate_ids_json, bot_id FROM harness_trials ORDER BY trial_id ASC",
  );
  const allSkills = s.all<{
    skill_id: string;
    bot_id: string | null;
    created_from_job_id: string | null;
    file_path_rel: string;
  }>(
    "SELECT skill_id, bot_id, created_from_job_id, file_path_rel FROM bot_skills ORDER BY skill_id ASC",
  );

  const evidenceTexts = readFormEvidenceTexts(s);
  const hasAttachments = hasAttachmentTable(s);
  const hasProjectTables = hasTable(s, "project_runs");
  const hasFormTables = hasTable(s, "form_submissions");
  const hasCardTables = hasTable(s, "task_cards");

  const activeJobCount = botJobs.filter((j) => !TERMINAL_JOB_STATUSES.has(j.status)).length;
  const activeActionCount =
    s.get<{ n: number }>(
      `SELECT count(*) n FROM action_executions
       WHERE bot_id=? AND status IN ('executing','outcome_unknown','pending_exec')`,
      botId,
    )?.n ?? 0;
  const activeLeaseCount = hasFormTables
    ? (s.get<{ n: number }>(
        `SELECT count(*) n FROM card_leases l
         JOIN task_cards c ON c.card_id=l.card_id
         WHERE c.bot_id=?`,
        botId,
      )?.n ?? 0)
    : 0;

  const globalBlocker =
    activeJobCount > 0 || activeActionCount > 0 || activeLeaseCount > 0
      ? "存在未收敛的活动任务、租约或未知外部动作"
      : "";

  const jobById = new Map<string, JobRow>(botJobs.map((j) => [j.job_id, j]));
  const jobBlockerMap = new Map<string, string>();

  for (const job of botJobs) {
    const own = collectJobBlockers(
      s,
      bot,
      job,
      allBotJobIds,
      allComparableJobs,
      allTrials,
      allSkills,
      evidenceTexts,
      hasAttachments,
      hasProjectTables,
      hasFormTables,
      hasCardTables,
    );
    const blocked = own.reason || globalBlocker;
    const category: CleanupCategory = own.reason
      ? own.category
      : globalBlocker
        ? "unresolved_dep"
        : "exclusive_optional";
    jobBlockerMap.set(job.job_id, blocked);
    const actionCount =
      s.get<{ n: number }>("SELECT count(*) n FROM action_executions WHERE job_id=?", job.job_id)
        ?.n ?? 0;
    const ticketCount =
      s.get<{ n: number }>("SELECT count(*) n FROM approval_tickets WHERE job_id=?", job.job_id)
        ?.n ?? 0;
    entries.push({
      id: `job:${job.job_id}`,
      kind: "job",
      category,
      targetRef: job.job_id,
      label: `任务 ${job.job_id.slice(0, 8)} · ${job.status} · 可回退:否`,
      blocked,
      fingerprint: {
        status: job.status,
        updated_at: job.updated_at,
        auth_generation: job.auth_generation,
        scope_sha256: hash(job.scope_json),
        summary_sha256: job.summary_md === null ? null : hash(job.summary_md),
        actionCount,
        ticketCount,
      },
    });
  }

  for (const routine of s.all<{
    routine_id: string;
    name: string;
    enabled: number;
    updated_at: number;
  }>(
    "SELECT routine_id, name, enabled, updated_at FROM bot_routines WHERE bot_id=? ORDER BY routine_id ASC",
    botId,
  )) {
    const refJob = s.get("SELECT 1 FROM job_runs WHERE routine_id=? LIMIT 1", routine.routine_id);
    const blocked =
      globalBlocker ||
      (routine.enabled !== 0 ? "例程仍启用" : "") ||
      (refJob ? "被历史任务引用，暂缓清理" : "");
    entries.push({
      id: `routine:${routine.routine_id}`,
      kind: "routine",
      category: blocked ? "unresolved_dep" : "exclusive_optional",
      targetRef: routine.routine_id,
      label: `例程 ${routine.name} · 可回退:否`,
      blocked,
      fingerprint: {
        enabled: routine.enabled,
        updated_at: routine.updated_at,
        hasRef: Boolean(refJob),
      },
    });
  }

  for (const skill of allSkills.filter((sk) => sk.bot_id === botId)) {
    const refRoutine = s.get("SELECT 1 FROM bot_routines WHERE skill_id=? LIMIT 1", skill.skill_id);
    const blocked = globalBlocker || (refRoutine ? "被例程引用，暂缓清理" : "");
    entries.push({
      id: `skill:${skill.skill_id}`,
      kind: "skill",
      category: blocked ? "unresolved_dep" : "exclusive_optional",
      targetRef: skill.skill_id,
      label: `技能记录 ${skill.skill_id.slice(0, 8)} · 可回退:否`,
      blocked,
      fingerprint: { file_path_rel: skill.file_path_rel, hasRef: Boolean(refRoutine) },
    });
  }

  for (const link of s.all<{
    upstream: string;
    downstream: string;
    up_bot: string;
    down_bot: string;
  }>(
    `SELECT l.upstream, l.downstream, u.bot_id up_bot, d.bot_id down_bot
     FROM task_links l
     JOIN job_runs u ON u.job_id=l.upstream
     JOIN job_runs d ON d.job_id=l.downstream
     WHERE u.bot_id=? OR d.bot_id=?
     ORDER BY l.upstream ASC, l.downstream ASC`,
    botId,
    botId,
  )) {
    const isCross = link.up_bot !== link.down_bot;
    const linkHash = hash(`${link.upstream}:${link.downstream}`);
    entries.push({
      id: `link:${linkHash}`,
      kind: "task_link",
      category: isCross ? "shared_disconnect" : "unresolved_dep",
      targetRef: `${link.upstream}:${link.downstream}`,
      label: `${isCross ? "跨 Bot 引用连线" : "任务引用连线"} ${link.upstream.slice(0, 8)}→${link.downstream.slice(0, 8)}`,
      blocked: isCross ? "跨 Bot 共享依赖，只读保留" : "历史任务连线，暂不级联删除",
      fingerprint: { up_bot: link.up_bot, down_bot: link.down_bot },
    });
  }

  for (const edge of s.all<{
    handoff_id: string;
    from_bot_id: string;
    to_bot_id: string;
    status: string;
  }>(
    `SELECT handoff_id, from_bot_id, to_bot_id, status FROM handoff_edges
     WHERE from_bot_id=? OR to_bot_id=? ORDER BY handoff_id ASC`,
    botId,
    botId,
  )) {
    const isCross = edge.from_bot_id !== edge.to_bot_id;
    entries.push({
      id: `handoff:${edge.handoff_id}`,
      kind: "handoff",
      category: isCross ? "shared_disconnect" : "retain_evidence",
      targetRef: edge.handoff_id,
      label: `${isCross ? "跨 Bot 委派边" : "委派边"} ${edge.handoff_id.slice(0, 8)} · ${edge.status}`,
      blocked: isCross ? "跨 Bot 共享委派，只读保留" : "保留委派历史记录",
      fingerprint: {
        from_bot_id: edge.from_bot_id,
        to_bot_id: edge.to_bot_id,
        status: edge.status,
      },
    });
  }

  if (hasCardTables) {
    for (const edge of s.all<{
      edge_id: string;
      src_bot: string;
      dst_bot: string;
      enabled: number;
      revision: number;
    }>(
      `SELECT r.edge_id, s.bot_id src_bot, d.bot_id dst_bot, r.enabled, r.revision
       FROM card_edges r
       JOIN task_cards s ON s.card_id=r.source_id
       JOIN task_cards d ON d.card_id=r.target_id
       WHERE s.bot_id=? OR d.bot_id=?
       ORDER BY r.edge_id ASC`,
      botId,
      botId,
    )) {
      const isCross = edge.src_bot !== edge.dst_bot;
      entries.push({
        id: `edge:${edge.edge_id}`,
        kind: "card_edge",
        category: isCross ? "shared_disconnect" : "retain_evidence",
        targetRef: edge.edge_id,
        label: `${isCross ? "跨 Bot 触发边" : "触发边"} ${edge.edge_id.slice(0, 8)}`,
        blocked: isCross ? "跨 Bot 共享触发边，只读保留" : "保留历史触发边记录",
        fingerprint: {
          src_bot: edge.src_bot,
          dst_bot: edge.dst_bot,
          enabled: edge.enabled,
          revision: edge.revision,
        },
      });
    }
  }

  // Existing quarantined items for this bot are visible (read-only) here;
  // final destruction always goes through planDestruction + confirmDestruction.
  for (const qItem of s.all<{
    plan_id: string;
    item_id: string;
    target_ref: string;
    state: string;
    meta_json: string;
  }>(
    `SELECT plan_id, item_id, target_ref, state, meta_json FROM cleanup_items
     WHERE bot_id=? AND kind='file' AND state IN ('quarantined','quarantining','destroying','needs_reconcile')
     ORDER BY plan_id ASC, item_id ASC`,
    botId,
  )) {
    const qId = `qfile:${hash(`${qItem.plan_id}:${qItem.item_id}`)}`;
    entries.push({
      id: qId,
      kind: "file",
      category: "backup_review",
      targetRef: qItem.target_ref,
      label: `已隔离文件 ${NodePath.basename(qItem.target_ref)} · 状态:${qItem.state}`,
      blocked:
        qItem.state === "quarantined"
          ? "已隔离，需在最终销毁阶段单独确认"
          : "存在未完成文件阶段，需先核对恢复",
      fingerprint: { state: qItem.state, meta_sha256: hash(qItem.meta_json) },
    });
  }

  // Inspect vault files read-only without arbitrary recursion.
  let quarantineDev: bigint | null = null;
  try {
    quarantineDev = inspectQuarantineBaseDevice(s.root);
  } catch {
    quarantineDev = null;
  }

  const vault = resolveVaultReadOnly(s, bot);
  if (vault.blocker) {
    entries.push({
      id: `vault:${hash(`root:${bot.bot_id}`)}`,
      kind: "shared_dep",
      category: "unresolved_dep",
      targetRef: bot.vault_dir_rel,
      label: `专属目录 ${bot.vault_dir_rel}`,
      blocked: vault.blocker,
      fingerprint: { blocker: vault.blocker },
    });
  } else if (vault.path && vault.pin) {
    inspectVaultDirectory(
      s,
      bot,
      vault.path,
      vault.pin,
      globalBlocker,
      jobById,
      jobBlockerMap,
      otherJobs,
      allSkills,
      quarantineDev,
      entries,
    );
  }

  // Report any external workspace path referenced by this bot's jobs as blocked (never scanned).
  for (const job of botJobs) {
    if (!job.workspace_path) continue;
    const insideVault =
      vault.path !== null &&
      (job.workspace_path === vault.path || isStrictWithin(vault.path, job.workspace_path));
    if (!insideVault) {
      entries.push({
        id: `vault:${hash(`ext:${job.job_id}:${job.workspace_path}`)}`,
        kind: "shared_dep",
        category: "unresolved_dep",
        targetRef: `external:${job.job_id}`,
        label: `外部工作区 (${job.job_id.slice(0, 8)})`,
        blocked: "外部或共享工作区路径，禁止扫描和删除",
        fingerprint: { job_id: job.job_id, workspace_sha256: hash(job.workspace_path) },
      });
    }
  }

  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const digestPayload = {
    domain: PLAN_DOMAIN,
    botId: bot.bot_id,
    removedAt: bot.removed_at,
    providerId: bot.provider_id,
    status: bot.status,
    authGeneration: bot.auth_generation,
    autoTriggerEnabled: bot.auto_trigger_enabled,
    evoEnabled: bot.evo_enabled,
    vaultDirRel: bot.vault_dir_rel,
    vaultIdentity: bot.vault_identity,
    activeJobCount,
    activeActionCount,
    activeLeaseCount,
    nonTargetCounts: counts,
    entries: entries.map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      category: entry.category,
      targetRef: entry.targetRef,
      blocked: entry.blocked,
      fingerprint: entry.fingerprint,
    })),
  };

  return {
    bot,
    digest: hash(canonicalStringify(digestPayload)),
    entries,
    nonTargetCounts: counts,
  };
}

function inspectVaultDirectory(
  s: BotStore,
  bot: BotRow,
  vaultPath: string,
  vaultPin: FilePin,
  globalBlocker: string,
  jobById: ReadonlyMap<string, JobRow>,
  jobBlockerMap: ReadonlyMap<string, string>,
  otherJobs: readonly JobRow[],
  allSkills: readonly { skill_id: string; bot_id: string | null; file_path_rel: string }[],
  quarantineDev: bigint | null,
  entries: SnapshotEntry[],
): void {
  let topEntries: NodeFS.Dirent[];
  try {
    topEntries = NodeFS.readdirSync(vaultPath, { withFileTypes: true });
  } catch {
    entries.push({
      id: `vault:${hash(`readdir:${bot.bot_id}`)}`,
      kind: "shared_dep",
      category: "unresolved_dep",
      targetRef: bot.vault_dir_rel,
      label: `专属目录 ${bot.vault_dir_rel}`,
      blocked: "专属目录无法读取，已阻断扫描",
      fingerprint: { error: "readdir" },
    });
    return;
  }

  if (topEntries.length > MAX_DIR_ENTRIES) {
    entries.push({
      id: `vault:${hash(`limit:${bot.bot_id}`)}`,
      kind: "shared_dep",
      category: "unresolved_dep",
      targetRef: bot.vault_dir_rel,
      label: `专属目录条目超限 (${topEntries.length})`,
      blocked: "目录条目超过安全上限，拒绝截断清理",
      fingerprint: { count: topEntries.length },
    });
    return;
  }

  topEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const dirent of topEntries) {
    const name = dirent.name;
    const fullPath = NodePath.join(vaultPath, name);
    const st = lstatIfExists(fullPath);
    if (st === null) continue;

    if (st.isSymbolicLink()) {
      entries.push({
        id: `vault:${hash(`symlink:${name}`)}`,
        kind: "shared_dep",
        category: "unresolved_dep",
        targetRef: name,
        label: `符号链接 ${name}`,
        blocked: "符号链接，禁止跟随或清理",
        fingerprint: { ino: st.ino.toString(), dev: st.dev.toString() },
      });
      continue;
    }

    if (st.isFile()) {
      inspectSingleFileEntry(
        s,
        bot,
        vaultPath,
        vaultPin,
        name,
        fullPath,
        st,
        globalBlocker,
        "",
        otherJobs,
        allSkills,
        quarantineDev,
        entries,
      );
      continue;
    }

    if (st.isDirectory()) {
      // Only descend one level into a verified job directory owned exclusively by this bot.
      const job = jobById.get(name);
      if (
        !job ||
        job.workspace_path !== fullPath ||
        name.startsWith(".") ||
        name.toLowerCase() === ".git"
      ) {
        entries.push({
          id: `vault:${hash(`dir:${name}`)}`,
          kind: "shared_dep",
          category: "unresolved_dep",
          targetRef: name,
          label: `子目录 ${name}`,
          blocked: "未核实或非任务专属子目录，禁止递归",
          fingerprint: { ino: st.ino.toString(), dev: st.dev.toString() },
        });
        continue;
      }

      let dirPin: FilePin;
      try {
        dirPin = pinOwnedDir(fullPath);
      } catch {
        entries.push({
          id: `vault:${hash(`dir:${name}`)}`,
          kind: "shared_dep",
          category: "unresolved_dep",
          targetRef: name,
          label: `任务目录 ${name.slice(0, 8)}`,
          blocked: "任务目录身份或权限异常，禁止扫描",
          fingerprint: { ino: st.ino.toString(), dev: st.dev.toString() },
        });
        continue;
      }
      if (job.workspace_pin) {
        const expectedPin = parsePinString(job.workspace_pin);
        if (!expectedPin || !samePin(dirPin, expectedPin)) {
          entries.push({
            id: `vault:${hash(`dir:${name}`)}`,
            kind: "shared_dep",
            category: "unresolved_dep",
            targetRef: name,
            label: `任务目录 ${name.slice(0, 8)}`,
            blocked: "任务目录身份与记录不符，禁止扫描",
            fingerprint: { ino: dirPin.ino.toString(), dev: dirPin.dev.toString() },
          });
          continue;
        }
      }

      let childEntries: NodeFS.Dirent[];
      try {
        childEntries = NodeFS.readdirSync(fullPath, { withFileTypes: true });
      } catch {
        entries.push({
          id: `vault:${hash(`readdir:${name}`)}`,
          kind: "shared_dep",
          category: "unresolved_dep",
          targetRef: name,
          label: `任务目录 ${name.slice(0, 8)}`,
          blocked: "任务目录无法读取，禁止扫描",
          fingerprint: { error: "readdir" },
        });
        continue;
      }
      if (childEntries.length > MAX_DIR_ENTRIES) {
        entries.push({
          id: `vault:${hash(`limit:${name}`)}`,
          kind: "shared_dep",
          category: "unresolved_dep",
          targetRef: name,
          label: `任务目录条目超限 ${name.slice(0, 8)}`,
          blocked: "任务目录条目超过安全上限，拒绝截断清理",
          fingerprint: { count: childEntries.length },
        });
        continue;
      }
      childEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const jobBlocker = jobBlockerMap.get(job.job_id) ?? "";
      for (const child of childEntries) {
        const rel = `${name}/${child.name}`;
        const childPath = NodePath.join(fullPath, child.name);
        const childSt = lstatIfExists(childPath);
        if (childSt === null) continue;
        if (childSt.isSymbolicLink()) {
          entries.push({
            id: `vault:${hash(`symlink:${rel}`)}`,
            kind: "shared_dep",
            category: "unresolved_dep",
            targetRef: rel,
            label: `符号链接 ${rel}`,
            blocked: "符号链接，禁止跟随或清理",
            fingerprint: { ino: childSt.ino.toString(), dev: childSt.dev.toString() },
          });
        } else if (childSt.isFile()) {
          inspectSingleFileEntry(
            s,
            bot,
            vaultPath,
            vaultPin,
            rel,
            childPath,
            childSt,
            globalBlocker,
            jobBlocker ? "所属任务受阻，暂不隔离文件" : "",
            otherJobs,
            allSkills,
            quarantineDev,
            entries,
          );
        } else {
          entries.push({
            id: `vault:${hash(`other:${rel}`)}`,
            kind: "shared_dep",
            category: "unresolved_dep",
            targetRef: rel,
            label: `子项 ${rel}`,
            blocked: "非普通文件或嵌套目录，禁止递归",
            fingerprint: { ino: childSt.ino.toString(), dev: childSt.dev.toString() },
          });
        }
      }
    } else {
      entries.push({
        id: `vault:${hash(`special:${name}`)}`,
        kind: "shared_dep",
        category: "unresolved_dep",
        targetRef: name,
        label: `特殊文件 ${name}`,
        blocked: "非普通文件，禁止处理",
        fingerprint: { ino: st.ino.toString(), dev: st.dev.toString() },
      });
    }
  }
}

function inspectSingleFileEntry(
  s: BotStore,
  bot: BotRow,
  vaultPath: string,
  vaultPin: FilePin,
  relativePath: string,
  fullPath: string,
  st: NodeFS.BigIntStats,
  globalBlocker: string,
  jobContextBlocker: string,
  otherJobs: readonly JobRow[],
  allSkills: readonly { skill_id: string; bot_id: string | null; file_path_rel: string }[],
  quarantineDev: bigint | null,
  entries: SnapshotEntry[],
): void {
  const fileId = `file:${hash(relativePath)}`;
  try {
    validateRelativeCleanupPath(relativePath);
  } catch {
    entries.push({
      id: fileId,
      kind: "file",
      category: "unresolved_dep",
      targetRef: relativePath,
      label: `文件 ${relativePath} (${st.size} B)`,
      blocked: "隐藏、暂存或非法文件名，禁止自动清理",
      fingerprint: {
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
        nlink: st.nlink.toString(),
      },
    });
    return;
  }

  if (st.nlink !== 1n) {
    entries.push({
      id: fileId,
      kind: "file",
      category: "shared_disconnect",
      targetRef: relativePath,
      label: `文件 ${relativePath} (${st.size} B)`,
      blocked: "硬链接文件，禁止自动清理",
      fingerprint: {
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
        nlink: st.nlink.toString(),
      },
    });
    return;
  }

  if ((st.mode & 0o111n) !== 0n) {
    entries.push({
      id: fileId,
      kind: "file",
      category: "unresolved_dep",
      targetRef: relativePath,
      label: `文件 ${relativePath} (${st.size} B)`,
      blocked: "可执行文件，拒绝自动清理",
      fingerprint: {
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
        mode: st.mode.toString(),
      },
    });
    return;
  }

  if (st.size > MAX_QUARANTINE_FILE_BYTES) {
    entries.push({
      id: fileId,
      kind: "file",
      category: "unresolved_dep",
      targetRef: relativePath,
      label: `文件 ${relativePath} (${st.size} B)`,
      blocked: "文件超过安全上限，拒绝自动清理",
      fingerprint: {
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
      },
    });
    return;
  }

  let verified;
  try {
    verified = hashVerifiedRegularFile(vaultPath, fullPath, 1n);
  } catch {
    entries.push({
      id: fileId,
      kind: "file",
      category: "unresolved_dep",
      targetRef: relativePath,
      label: `文件 ${relativePath}`,
      blocked: "文件归属或稳定性校验失败，禁止清理",
      fingerprint: {
        dev: st.dev.toString(),
        ino: st.ino.toString(),
        size: st.size.toString(),
      },
    });
    return;
  }

  const decision = buildFileBlocker(
    s,
    bot,
    relativePath,
    fullPath,
    globalBlocker,
    jobContextBlocker,
    otherJobs,
    allSkills,
    quarantineDev,
    verified.dev,
  );
  const pin = serializeMeta(verified);
  entries.push({
    id: fileId,
    kind: "file",
    category: decision.category,
    targetRef: relativePath,
    label: `独占文件 ${relativePath} (${verified.size} B) · 可回退:隔离恢复`,
    blocked: decision.blocked,
    fingerprint: {
      dev: verified.dev.toString(),
      ino: verified.ino.toString(),
      size: verified.size.toString(),
      mode: verified.mode.toString(),
      uid: verified.uid.toString(),
      nlink: verified.nlink.toString(),
      mtimeNs: verified.mtimeNs.toString(),
      ctimeNs: verified.ctimeNs.toString(),
      sha256: verified.sha256,
    },
    fileMeta: {
      vaultRoot: vaultPath,
      vaultPin,
      relativePath,
      pin,
    },
  });
}

function validateSelection(selected: unknown, entries: readonly SnapshotEntry[]): SnapshotEntry[] {
  need(Array.isArray(selected), invalid);
  const byId = new Map<string, SnapshotEntry>(entries.map((entry) => [entry.id, entry]));
  const seen = new Set<string>();
  const out: SnapshotEntry[] = [];
  for (const id of selected) {
    need(typeof id === "string" && id.length > 0 && !seen.has(id), invalid);
    seen.add(id);
    const entry = byId.get(id);
    need(entry !== undefined, stale);
    need(entry.blocked === "", stale);
    out.push(entry);
  }
  return out;
}

// An interrupted plan must be reconciled explicitly before a new selection.
// Only previously confirmed rows of the locked plan may be inspected. A
// crash never turns a new file or an unselected row into a deletion target.
function interruptedPlan(e: BotEngine, botId: string): CleanupPlan | undefined {
  const lock = e.s.get<{ plan_id: string; digest: string; auth_generation: number }>(
    `SELECT p.plan_id,p.digest,p.auth_generation FROM cleanup_locks l JOIN cleanup_plans p
     ON l.plan_id=p.plan_id AND l.bot_id=p.bot_id WHERE l.bot_id=?`,
    botId,
  );
  if (!lock) return;
  const b = requireRemovedGeminiBot(e.s, botId);
  need(b.auth_generation === lock.auth_generation, stale);
  const pending = e.s.all<{ item_id: string; state: string; meta_json: string }>(
    "SELECT item_id,state,meta_json FROM cleanup_items WHERE bot_id=? AND plan_id=? ORDER BY item_id",
    botId,
    lock.plan_id,
  );
  return {
    digest: hash(canonicalStringify({ botId, lock, pending })),
    items: [
      {
        id: "reconcile:" + lock.plan_id,
        label:
          "核对中断计划 " +
          lock.plan_id.slice(0, 8) +
          " · 仅收尾已确认的隔离，保留未销毁副本，不重试删除",
        blocked: "",
      },
    ],
  };
}

export function planCleanup(e: BotEngine, botId: string): CleanupPlan {
  const interrupted = interruptedPlan(e, botId);
  if (interrupted) return interrupted;
  const snapshot = buildCleanupSnapshot(e, botId);
  return {
    digest: snapshot.digest,
    items: snapshot.entries.map(({ id, label, blocked }) => ({ id, label, blocked })),
  };
}

function emptyReport(phase: CleanupExecutionReport["phase"]): CleanupExecutionReport {
  return {
    planId: "",
    phase,
    processed: [],
    retained: [],
    blocked: [],
    needsReconcile: [],
  };
}

function deleteSelectedDbEntry(s: BotStore, bot: BotRow, entry: SnapshotEntry): void {
  if (entry.kind === "routine") {
    need(!s.get("SELECT 1 FROM job_runs WHERE routine_id=? LIMIT 1", entry.targetRef), stale);
    need(
      s.run(
        "DELETE FROM bot_routines WHERE routine_id=? AND bot_id=? AND enabled=0",
        entry.targetRef,
        bot.bot_id,
      ) === 1,
      stale,
    );
    return;
  }

  if (entry.kind === "skill") {
    need(!s.get("SELECT 1 FROM bot_routines WHERE skill_id=? LIMIT 1", entry.targetRef), stale);
    need(
      s.run("DELETE FROM bot_skills WHERE skill_id=? AND bot_id=?", entry.targetRef, bot.bot_id) ===
        1,
      stale,
    );
    return;
  }

  if (entry.kind === "job") {
    const jobId = entry.targetRef;
    const job = s.get<JobRow>(
      "SELECT * FROM job_runs WHERE job_id=? AND bot_id=?",
      jobId,
      bot.bot_id,
    );
    need(job !== undefined && TERMINAL_JOB_STATUSES.has(job.status), stale);
    need(!s.get("SELECT 1 FROM action_executions WHERE job_id=? LIMIT 1", jobId), stale);
    need(
      !s.get(
        "SELECT 1 FROM approval_tickets WHERE job_id=? AND status IN ('pending','approved','modified','conflict') LIMIT 1",
        jobId,
      ),
      stale,
    );
    need(!s.get("SELECT 1 FROM runlog_entries WHERE job_id=? LIMIT 1", jobId), stale);
    need(
      !(
        hasAttachmentTable(s) &&
        s.get("SELECT 1 FROM job_attachments WHERE job_id=? LIMIT 1", jobId)
      ),
      stale,
    );
    need(
      !s.get("SELECT 1 FROM task_links WHERE upstream=? OR downstream=? LIMIT 1", jobId, jobId),
      stale,
    );
    need(
      !s.get(
        "SELECT 1 FROM handoff_edges WHERE from_job_id=? OR to_job_id=? LIMIT 1",
        jobId,
        jobId,
      ),
      stale,
    );
    need(!s.get("SELECT 1 FROM task_numbers WHERE previous_id=? LIMIT 1", jobId), stale);
    need(
      !s.get(
        "SELECT 1 FROM job_runs WHERE parent_job_id=? OR (root_job_id=? AND job_id<>?) LIMIT 1",
        jobId,
        jobId,
        jobId,
      ),
      stale,
    );
    need(
      !s.get(
        "SELECT 1 FROM harness_trials WHERE root_job_id=? OR ref_job_id=? OR candidate_ids_json LIKE ? LIMIT 1",
        jobId,
        jobId,
        `%${jobId}%`,
      ),
      stale,
    );
    need(!s.get("SELECT 1 FROM bot_skills WHERE created_from_job_id=? LIMIT 1", jobId), stale);
    if (hasTable(s, "form_submissions")) {
      need(
        !s.get("SELECT 1 FROM card_leases WHERE job_id=? LIMIT 1", jobId) &&
          !s.get(
            "SELECT 1 FROM form_submissions WHERE origin=? OR parent_id=? LIMIT 1",
            jobId,
            jobId,
          ) &&
          !s.get(
            "SELECT 1 FROM form_retries WHERE previous_id=? OR job_id=? LIMIT 1",
            jobId,
            jobId,
          ) &&
          !s.get("SELECT 1 FROM form_outbox WHERE job_id=? LIMIT 1", jobId),
        stale,
      );
    }
    if (hasTable(s, "project_runs")) {
      need(
        !s.get("SELECT 1 FROM project_runs WHERE root=? LIMIT 1", jobId) &&
          !s.get("SELECT 1 FROM project_steps WHERE job=? LIMIT 1", jobId) &&
          !s.get("SELECT 1 FROM project_inputs WHERE source=? LIMIT 1", jobId) &&
          !s.get("SELECT 1 FROM project_findings WHERE review=? LIMIT 1", jobId),
        stale,
      );
    }
    for (const other of s.all<{
      scope_json: string;
      artifacts_json: string;
      checkpoint_json: string | null;
    }>("SELECT scope_json, artifacts_json, checkpoint_json FROM job_runs WHERE job_id<>?", jobId)) {
      need(
        !other.scope_json.includes(jobId) &&
          !other.artifacts_json.includes(jobId) &&
          !(other.checkpoint_json?.includes(jobId) ?? false),
        stale,
      );
    }
    need(!readFormEvidenceTexts(s).some((txt) => txt.includes(jobId)), stale);

    const cardIds: string[] = [];
    if (hasTable(s, "task_cards")) {
      for (const att of s.all<{ card_id: string }>(
        "SELECT card_id FROM card_attempts WHERE job_id=?",
        jobId,
      )) {
        need(
          !s.get(
            "SELECT 1 FROM card_attempts WHERE card_id=? AND job_id<>? LIMIT 1",
            att.card_id,
            jobId,
          ),
          stale,
        );
        need(
          !s.get(
            "SELECT 1 FROM card_edges WHERE source_id=? OR target_id=? LIMIT 1",
            att.card_id,
            att.card_id,
          ),
          stale,
        );
        if (hasTable(s, "form_submissions")) {
          need(
            !s.get("SELECT 1 FROM card_leases WHERE card_id=? LIMIT 1", att.card_id) &&
              !s.get("SELECT 1 FROM form_deliveries WHERE target_id=? LIMIT 1", att.card_id),
            stale,
          );
        }
        cardIds.push(att.card_id);
      }
      if (s.get("SELECT 1 FROM task_cards WHERE card_id=? AND bot_id=?", jobId, bot.bot_id)) {
        if (!cardIds.includes(jobId)) cardIds.push(jobId);
      }
    }

    s.run("DELETE FROM task_order WHERE job_id=?", jobId);
    if (hasTable(s, "card_attempts")) s.run("DELETE FROM card_attempts WHERE job_id=?", jobId);
    s.run("DELETE FROM task_numbers WHERE job_id=?", jobId);
    need(s.run("DELETE FROM job_runs WHERE job_id=? AND bot_id=?", jobId, bot.bot_id) === 1, stale);
    for (const cardId of cardIds) {
      if (
        !s.get("SELECT 1 FROM card_attempts WHERE card_id=? LIMIT 1", cardId) &&
        !s.get("SELECT 1 FROM card_edges WHERE source_id=? OR target_id=? LIMIT 1", cardId, cardId)
      ) {
        s.run("DELETE FROM task_cards WHERE card_id=? AND bot_id=?", cardId, bot.bot_id);
      }
    }
    return;
  }

  throw localError(invalid);
}

export function confirmCleanup(
  e: BotEngine,
  botId: string,
  digest: string,
  selected: string[],
): CleanupExecutionReport {
  const { s } = e;
  need(protocolUUID(botId) && typeof digest === "string" && SHA256.test(digest), invalid);
  need(Array.isArray(selected), invalid);
  const interrupted = interruptedPlan(e, botId);
  if (interrupted) {
    need(
      sameDigest(interrupted.digest, digest) &&
        selected.length === 1 &&
        selected[0] === interrupted.items[0]?.id,
      stale,
    );
    return reconcileCleanup(e, botId);
  }
  if (selected.length === 0) {
    const snap = buildCleanupSnapshot(e, botId);
    need(sameDigest(snap.digest, digest), stale);
    return emptyReport("quarantine");
  }

  const planId = NodeCrypto.randomUUID();
  const report: CleanupExecutionReport = {
    planId,
    phase: "quarantine",
    processed: [],
    retained: [],
    blocked: [],
    needsReconcile: [],
  };

  let chosen: SnapshotEntry[] = [];
  let preCounts: NonTargetCounts;
  let lockedBot: BotRow;

  // Phase 1: Short transaction verifies snapshot digest, persists plan & lock.
  s.tx(() => {
    need(!s.get("SELECT 1 FROM cleanup_locks WHERE bot_id=?", botId), stale);
    const snap = buildCleanupSnapshot(e, botId);
    need(sameDigest(snap.digest, digest), stale);
    chosen = validateSelection(selected, snap.entries);
    preCounts = snap.nonTargetCounts;
    lockedBot = snap.bot;
    const now = e.clock();
    const chosenIds = new Set(chosen.map((c) => c.id));
    s.run(
      "INSERT INTO cleanup_plans(plan_id,bot_id,phase,digest,auth_generation,selected_json,state,created_at,updated_at) VALUES(?,?,'quarantine',?,?,?,'active',?,?)",
      planId,
      botId,
      snap.digest,
      snap.bot.auth_generation,
      JSON.stringify(chosen.map((c) => c.id)),
      now,
      now,
    );
    s.run("INSERT INTO cleanup_locks(bot_id,plan_id,locked_at) VALUES(?,?,?)", botId, planId, now);
    for (const entry of snap.entries) {
      const isSelected = chosenIds.has(entry.id);
      const state = isSelected ? "planned" : entry.blocked ? "blocked" : "retained";
      const meta = entry.fileMeta
        ? {
            vaultRoot: entry.fileMeta.vaultRoot,
            vaultPin: formatPin(entry.fileMeta.vaultPin),
            relativePath: entry.fileMeta.relativePath,
            pin: entry.fileMeta.pin,
          }
        : { fingerprint: entry.fingerprint };
      s.run(
        `INSERT INTO cleanup_items(plan_id,item_id,bot_id,kind,target_ref,category,meta_json,state,reason,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        planId,
        entry.id,
        botId,
        entry.kind,
        entry.targetRef,
        entry.category,
        JSON.stringify(meta),
        state,
        isSelected ? "" : entry.blocked,
        now,
      );
      if (!isSelected) {
        if (entry.blocked)
          report.blocked.push({ id: entry.id, state: "blocked", reason: entry.blocked });
        else report.retained.push({ id: entry.id, state: "retained", reason: "未勾选保留" });
      }
    }
    s.event("bot", botId, "cleanup_planned", now);
  });

  // Phase 2: Execute individual file quarantines outside the DB write transaction.
  const fileEntries = chosen.filter((entry) => entry.kind === "file");
  let stopFurther = false;
  for (const entry of fileEntries) {
    if (stopFurther) {
      const reason = "前序文件阶段需核对，已暂停";
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
          reason,
          e.clock(),
          planId,
          entry.id,
        );
      });
      report.blocked.push({ id: entry.id, state: "blocked", reason });
      continue;
    }
    const fm = entry.fileMeta!;
    s.tx(() => {
      s.run(
        "UPDATE cleanup_items SET state='quarantining',updated_at=? WHERE plan_id=? AND item_id=? AND state='planned'",
        e.clock(),
        planId,
        entry.id,
      );
    });
    const req = {
      vaultRoot: fm.vaultRoot,
      expectedVaultPin: fm.vaultPin,
      relativePath: fm.relativePath,
      expectedMeta: fm.pin,
      quarantineBase: s.root,
      planId,
      itemId: entry.id,
    };
    try {
      const res = quarantineFile(req);
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='quarantined',meta_json=?,reason='',updated_at=? WHERE plan_id=? AND item_id=?",
          JSON.stringify({
            vaultRoot: fm.vaultRoot,
            vaultPin: formatPin(fm.vaultPin),
            relativePath: fm.relativePath,
            pin: res.pin,
            relativeBlob: res.relativeBlob,
          }),
          e.clock(),
          planId,
          entry.id,
        );
      });
      report.processed.push({ id: entry.id, state: "quarantined", reason: "" });
    } catch {
      const status = reconcileQuarantinedFile(req);
      if (status === "quarantined") {
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='quarantined',reason='',updated_at=? WHERE plan_id=? AND item_id=?",
            e.clock(),
            planId,
            entry.id,
          );
        });
        report.processed.push({ id: entry.id, state: "quarantined", reason: "" });
      } else if (status === "not_started") {
        const reason = "文件状态变化，隔离已中止";
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            planId,
            entry.id,
          );
        });
        report.blocked.push({ id: entry.id, state: "blocked", reason });
      } else {
        const reason = "文件阶段状态不确定，需先核对恢复";
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='needs_reconcile',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            planId,
            entry.id,
          );
        });
        report.needsReconcile.push({ id: entry.id, state: "needs_reconcile", reason });
        stopFurther = true;
      }
    }
  }

  // Phase 3: Execute selected DB deletions in dependency order with FK + non-target checks.
  const dbEntries = chosen
    .filter((entry) => entry.kind !== "file")
    .sort((a, b) => {
      const rank = (k: CleanupItemKind) => (k === "routine" ? 0 : k === "skill" ? 1 : 2);
      return rank(a.kind) - rank(b.kind);
    });

  if (!stopFurther && dbEntries.length > 0) {
    s.tx(() => {
      const currentBot = requireRemovedGeminiBot(s, botId);
      need(currentBot.auth_generation === lockedBot!.auth_generation, stale);
      need(!s.get("PRAGMA foreign_key_check"), invalid);
      const before = nonTargetCounts(s, botId);
      need(sameCounts(before, preCounts!), stale);
      for (const entry of dbEntries) {
        s.db.exec("SAVEPOINT cleanup_item");
        try {
          deleteSelectedDbEntry(s, currentBot, entry);
          s.run(
            "UPDATE cleanup_items SET state='deleted',reason='',updated_at=? WHERE plan_id=? AND item_id=?",
            e.clock(),
            planId,
            entry.id,
          );
          s.db.exec("RELEASE SAVEPOINT cleanup_item");
          report.processed.push({ id: entry.id, state: "deleted", reason: "" });
        } catch {
          s.db.exec("ROLLBACK TO SAVEPOINT cleanup_item");
          s.db.exec("RELEASE SAVEPOINT cleanup_item");
          const reason = "依赖已变化，数据库项已保留";
          s.run(
            "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            planId,
            entry.id,
          );
          report.blocked.push({ id: entry.id, state: "blocked", reason });
        }
      }
      need(!s.get("PRAGMA foreign_key_check"), invalid);
      const after = nonTargetCounts(s, botId);
      need(sameCounts(after, preCounts!), stale);
    });
  } else if (stopFurther) {
    for (const entry of dbEntries) {
      const reason = "前序文件阶段需核对，数据库项已暂停";
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
          reason,
          e.clock(),
          planId,
          entry.id,
        );
      });
      report.blocked.push({ id: entry.id, state: "blocked", reason });
    }
  }

  // Phase 4: Finalize plan status and release lock unless reconciliation is required.
  s.tx(() => {
    const now = e.clock();
    const state =
      report.needsReconcile.length > 0
        ? "needs_reconcile"
        : report.blocked.some((b) => selected.includes(b.id))
          ? "partial"
          : "completed";
    s.run("UPDATE cleanup_plans SET state=?,updated_at=? WHERE plan_id=?", state, now, planId);
    if (state !== "needs_reconcile") {
      s.run("DELETE FROM cleanup_locks WHERE bot_id=? AND plan_id=?", botId, planId);
    }
    s.event("bot", botId, `cleanup_${state}`, now);
  });

  return report;
}

type DestructionEntry = {
  id: string;
  sourcePlanId: string;
  sourceItemId: string;
  relativePath: string;
  pin: SerializedFilePin;
  state: string;
  blocked: string;
  label: string;
};

function buildDestructionSnapshot(
  e: BotEngine,
  botId: string,
): {
  bot: BotRow;
  digest: string;
  entries: DestructionEntry[];
} {
  const { s } = e;
  const bot = requireRemovedGeminiBot(s, botId);
  const rows = s.all<{
    plan_id: string;
    item_id: string;
    target_ref: string;
    state: string;
    meta_json: string;
  }>(
    `SELECT plan_id, item_id, target_ref, state, meta_json FROM cleanup_items
     WHERE bot_id=? AND kind='file' AND state IN ('quarantined','quarantining','destroying','needs_reconcile')
     ORDER BY plan_id ASC, item_id ASC`,
    botId,
  );
  const entries: DestructionEntry[] = [];
  for (const row of rows) {
    const id = `qfile:${hash(`${row.plan_id}:${row.item_id}`)}`;
    let meta: { relativePath: string; pin: SerializedFilePin };
    try {
      meta = JSON.parse(row.meta_json) as { relativePath: string; pin: SerializedFilePin };
      need(
        typeof meta.relativePath === "string" && typeof meta.pin === "object" && meta.pin !== null,
        unsafe,
      );
    } catch {
      entries.push({
        id,
        sourcePlanId: row.plan_id,
        sourceItemId: row.item_id,
        relativePath: row.target_ref,
        pin: { dev: "0", ino: "0", size: "0", sha256: "0".repeat(64) },
        state: row.state,
        blocked: "隔离元数据异常，禁止销毁",
        label: `隔离文件 ${row.target_ref}`,
      });
      continue;
    }

    let blocked = "";
    if (row.state !== "quarantined") {
      blocked = "隔离阶段尚未核对完成，禁止销毁";
    } else {
      try {
        const blob = inspectQuarantinedBlob({
          quarantineBase: s.root,
          planId: row.plan_id,
          itemId: row.item_id,
          expectedMeta: meta.pin,
        });
        if (blob === null) blocked = "隔离文件缺失，需核对";
      } catch {
        blocked = "隔离文件身份或内容已变化，禁止销毁";
      }
    }

    entries.push({
      id,
      sourcePlanId: row.plan_id,
      sourceItemId: row.item_id,
      relativePath: meta.relativePath,
      pin: meta.pin,
      state: row.state,
      blocked,
      label: `最终销毁隔离副本 ${meta.relativePath} (${meta.pin.size} B) · 不可逆(不保证擦除其他备份)`,
    });
  }

  entries.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const digest = hash(
    canonicalStringify({
      domain: DESTROY_DOMAIN,
      botId: bot.bot_id,
      removedAt: bot.removed_at,
      authGeneration: bot.auth_generation,
      entries: entries.map((entry) => ({
        id: entry.id,
        sourcePlanId: entry.sourcePlanId,
        sourceItemId: entry.sourceItemId,
        relativePath: entry.relativePath,
        pin: entry.pin,
        state: entry.state,
        blocked: entry.blocked,
      })),
    }),
  );
  return { bot, digest, entries };
}

export function planDestruction(e: BotEngine, botId: string): CleanupPlan {
  const snap = buildDestructionSnapshot(e, botId);
  return {
    digest: snap.digest,
    items: snap.entries.map(({ id, label, blocked }) => ({ id, label, blocked })),
  };
}

// Restore only the exact file shown in a fresh quarantine listing. The
// qfile identifier names a (source plan, item) pair, not a filesystem path.
export function restoreFromPlan(e: BotEngine, botId: string, digest: string, id: string) {
  const snapshot = buildDestructionSnapshot(e, botId);
  need(sameDigest(snapshot.digest, digest), stale);
  const entry = snapshot.entries.find((row) => row.id === id);
  need(entry && !entry.blocked, stale);
  return restoreQuarantined(e, botId, entry.sourceItemId, entry.sourcePlanId);
}

export function confirmDestruction(
  e: BotEngine,
  botId: string,
  digest: string,
  selected: string[],
): CleanupExecutionReport {
  const { s } = e;
  need(protocolUUID(botId) && typeof digest === "string" && SHA256.test(digest), invalid);
  need(Array.isArray(selected), invalid);
  if (selected.length === 0) {
    const snap = buildDestructionSnapshot(e, botId);
    need(sameDigest(snap.digest, digest), stale);
    return emptyReport("destroy");
  }

  const destroyPlanId = NodeCrypto.randomUUID();
  const report: CleanupExecutionReport = {
    planId: destroyPlanId,
    phase: "destroy",
    processed: [],
    retained: [],
    blocked: [],
    needsReconcile: [],
  };

  let chosen: DestructionEntry[] = [];
  s.tx(() => {
    need(!s.get("SELECT 1 FROM cleanup_locks WHERE bot_id=?", botId), stale);
    const snap = buildDestructionSnapshot(e, botId);
    need(sameDigest(snap.digest, digest), stale);
    const byId = new Map(snap.entries.map((entry) => [entry.id, entry]));
    const seen = new Set<string>();
    for (const id of selected) {
      need(typeof id === "string" && id.length > 0 && !seen.has(id), invalid);
      seen.add(id);
      const entry = byId.get(id);
      need(entry !== undefined && entry.blocked === "", stale);
      chosen.push(entry);
    }
    const now = e.clock();
    s.run(
      "INSERT INTO cleanup_plans(plan_id,bot_id,phase,digest,auth_generation,selected_json,state,created_at,updated_at) VALUES(?,?,'destroy',?,?,?,'active',?,?)",
      destroyPlanId,
      botId,
      snap.digest,
      snap.bot.auth_generation,
      JSON.stringify(chosen.map((c) => c.id)),
      now,
      now,
    );
    s.run(
      "INSERT INTO cleanup_locks(bot_id,plan_id,locked_at) VALUES(?,?,?)",
      botId,
      destroyPlanId,
      now,
    );
    for (const entry of chosen) {
      need(
        s.run(
          "UPDATE cleanup_items SET state='destroying',updated_at=? WHERE plan_id=? AND item_id=? AND state='quarantined'",
          now,
          entry.sourcePlanId,
          entry.sourceItemId,
        ) === 1,
        stale,
      );
    }
    s.event("bot", botId, "destroy_planned", now);
  });

  for (const entry of chosen) {
    try {
      destroyQuarantinedFile({
        quarantineBase: s.root,
        planId: entry.sourcePlanId,
        itemId: entry.sourceItemId,
        expectedMeta: entry.pin,
      });
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='destroyed',reason='已移除隔离副本，不保证擦除所有磁盘或备份副本',updated_at=? WHERE plan_id=? AND item_id=?",
          e.clock(),
          entry.sourcePlanId,
          entry.sourceItemId,
        );
      });
      report.processed.push({
        id: entry.id,
        state: "destroyed",
        reason: "已移除隔离副本，不保证擦除所有磁盘或备份副本",
      });
    } catch {
      const reason = "销毁核实失败，需先核对隔离文件";
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='needs_reconcile',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
          reason,
          e.clock(),
          entry.sourcePlanId,
          entry.sourceItemId,
        );
      });
      report.needsReconcile.push({ id: entry.id, state: "needs_reconcile", reason });
    }
  }

  s.tx(() => {
    const now = e.clock();
    const state = report.needsReconcile.length > 0 ? "needs_reconcile" : "completed";
    s.run(
      "UPDATE cleanup_plans SET state=?,updated_at=? WHERE plan_id=?",
      state,
      now,
      destroyPlanId,
    );
    if (state !== "needs_reconcile") {
      s.run("DELETE FROM cleanup_locks WHERE bot_id=? AND plan_id=?", botId, destroyPlanId);
    }
    s.event("bot", botId, `destroy_${state}`, now);
  });

  return report;
}

export function restoreQuarantined(
  e: BotEngine,
  botId: string,
  itemId: string,
  expectedPlan?: string,
): RestoreResult {
  const { s } = e;
  requireRemovedGeminiBot(s, botId);
  need(typeof itemId === "string" && itemId.length > 0, invalid);
  need(!s.get("SELECT 1 FROM cleanup_locks WHERE bot_id=?", botId), stale);

  const row = s.get<{
    plan_id: string;
    item_id: string;
    state: string;
    meta_json: string;
  }>(
    `SELECT plan_id, item_id, state, meta_json FROM cleanup_items
     WHERE bot_id=? AND kind='file' AND item_id=? AND state='quarantined'
     ORDER BY updated_at DESC LIMIT 1`,
    botId,
    itemId,
  );
  need(!expectedPlan || row?.plan_id === expectedPlan, stale);
  need(row !== undefined, stale);

  let meta: {
    vaultRoot: string;
    vaultPin: string;
    relativePath: string;
    pin: SerializedFilePin;
  };
  try {
    meta = JSON.parse(row.meta_json) as typeof meta;
  } catch {
    throw localError(unsafe);
  }
  const vaultPin = parsePinString(meta.vaultPin);
  need(vaultPin !== null, unsafe);

  const restoredPin = restoreQuarantinedFile({
    vaultRoot: meta.vaultRoot,
    expectedVaultPin: vaultPin,
    relativePath: meta.relativePath,
    expectedMeta: meta.pin,
    quarantineBase: s.root,
    planId: row.plan_id,
    itemId: row.item_id,
  });

  s.tx(() => {
    const now = e.clock();
    need(
      s.run(
        "UPDATE cleanup_items SET state='restored',meta_json=?,reason='',updated_at=? WHERE plan_id=? AND item_id=? AND state='quarantined'",
        JSON.stringify({ ...meta, pin: restoredPin }),
        now,
        row.plan_id,
        row.item_id,
      ) === 1,
      stale,
    );
    s.event("bot", botId, "cleanup_restored", now);
  });

  return { itemId: row.item_id, state: "restored", pin: restoredPin };
}

export function reconcileCleanup(e: BotEngine, botId: string): CleanupExecutionReport {
  const { s } = e;
  requireRemovedGeminiBot(s, botId);

  const report: CleanupExecutionReport = {
    planId: "",
    phase: "reconcile",
    processed: [],
    retained: [],
    blocked: [],
    needsReconcile: [],
  };

  const lock = s.get<{ plan_id: string }>(
    "SELECT plan_id FROM cleanup_locks WHERE bot_id=?",
    botId,
  );
  need(lock, stale);
  report.planId = lock.plan_id;

  const pendingItems = s.all<{
    plan_id: string;
    item_id: string;
    kind: string;
    state: string;
    meta_json: string;
  }>(
    `SELECT plan_id, item_id, kind, state, meta_json FROM cleanup_items
     WHERE bot_id=? AND plan_id=? AND state IN ('planned','quarantining','destroying','needs_reconcile')
     ORDER BY plan_id ASC, item_id ASC`,
    botId,
    lock.plan_id,
  );

  for (const row of pendingItems) {
    if (row.state === "planned") {
      const reason = "清理中断，未执行";
      s.tx(() => {
        s.run(
          "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
          reason,
          e.clock(),
          row.plan_id,
          row.item_id,
        );
      });
      report.blocked.push({ id: row.item_id, state: "blocked", reason });
      continue;
    }

    if (row.state === "quarantining" && row.kind === "file") {
      let meta: {
        vaultRoot: string;
        vaultPin: string;
        relativePath: string;
        pin: SerializedFilePin;
      };
      let status: "quarantined" | "not_started" | "needs_reconcile" = "needs_reconcile";
      try {
        meta = JSON.parse(row.meta_json) as typeof meta;
        const vaultPin = parsePinString(meta.vaultPin);
        need(vaultPin !== null, unsafe);
        status = reconcileQuarantinedFile({
          vaultRoot: meta.vaultRoot,
          expectedVaultPin: vaultPin,
          relativePath: meta.relativePath,
          expectedMeta: meta.pin,
          quarantineBase: s.root,
          planId: row.plan_id,
          itemId: row.item_id,
        });
      } catch {
        status = "needs_reconcile";
      }
      if (status === "quarantined") {
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='quarantined',reason='',updated_at=? WHERE plan_id=? AND item_id=?",
            e.clock(),
            row.plan_id,
            row.item_id,
          );
        });
        report.processed.push({ id: row.item_id, state: "quarantined", reason: "" });
      } else if (status === "not_started") {
        const reason = "隔离前中断，原文件完好";
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='blocked',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            row.plan_id,
            row.item_id,
          );
        });
        report.blocked.push({ id: row.item_id, state: "blocked", reason });
      } else {
        const reason = "文件状态异常，仍需人工核对";
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='needs_reconcile',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            row.plan_id,
            row.item_id,
          );
        });
        report.needsReconcile.push({ id: row.item_id, state: "needs_reconcile", reason });
      }
      continue;
    }

    if (row.state === "destroying" && row.kind === "file") {
      try {
        const meta = JSON.parse(row.meta_json) as { pin: SerializedFilePin };
        const blob = inspectQuarantinedBlob({
          quarantineBase: s.root,
          planId: row.plan_id,
          itemId: row.item_id,
          expectedMeta: meta.pin,
        });
        if (blob === null) {
          s.tx(() => {
            s.run(
              "UPDATE cleanup_items SET state='destroyed',reason='核实隔离副本已移除',updated_at=? WHERE plan_id=? AND item_id=?",
              e.clock(),
              row.plan_id,
              row.item_id,
            );
          });
          report.processed.push({
            id: row.item_id,
            state: "destroyed",
            reason: "核实隔离副本已移除",
          });
        } else {
          // Never execute a deferred destruction silently on crash recovery.
          s.tx(() => {
            s.run(
              "UPDATE cleanup_items SET state='quarantined',reason='销毁中断，已安全回退为隔离状态',updated_at=? WHERE plan_id=? AND item_id=?",
              e.clock(),
              row.plan_id,
              row.item_id,
            );
          });
          report.retained.push({
            id: row.item_id,
            state: "quarantined",
            reason: "销毁中断，已安全回退为隔离状态",
          });
        }
      } catch {
        const reason = "销毁核实失败，仍需人工核对";
        s.tx(() => {
          s.run(
            "UPDATE cleanup_items SET state='needs_reconcile',reason=?,updated_at=? WHERE plan_id=? AND item_id=?",
            reason,
            e.clock(),
            row.plan_id,
            row.item_id,
          );
        });
        report.needsReconcile.push({ id: row.item_id, state: "needs_reconcile", reason });
      }
      continue;
    }

    report.needsReconcile.push({
      id: row.item_id,
      state: "needs_reconcile",
      reason: "仍需人工核对",
    });
  }

  s.tx(() => {
    if (report.needsReconcile.length === 0) {
      const now = e.clock();
      s.run(
        "UPDATE cleanup_plans SET state='partial',updated_at=? WHERE bot_id=? AND state IN ('active','needs_reconcile')",
        now,
        botId,
      );
      s.run("DELETE FROM cleanup_locks WHERE bot_id=?", botId);
      s.event("bot", botId, "cleanup_reconciled", now);
    }
  });

  return report;
}
