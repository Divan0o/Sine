import type { BotStore } from "./store.ts";
import { orderMigration } from "./taskOrder.ts";
export const migrationV1 = `
CREATE TABLE IF NOT EXISTS bots (
  bot_id               TEXT PRIMARY KEY,
  slug                 TEXT NOT NULL UNIQUE,
  display_name         TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('active', 'paused', 'archived')),
  auto_trigger_enabled INTEGER NOT NULL DEFAULT 0 CHECK (auto_trigger_enabled IN (0, 1)),
  auto_trigger_meta    TEXT NOT NULL DEFAULT '{}',
  vault_dir_rel        TEXT NOT NULL,
  soul_sha256          TEXT,
  memory_sha256        TEXT,
  provider_id          TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  connection_stamp     TEXT,
  account_stamp        TEXT,
  thinking_level       TEXT NOT NULL DEFAULT 'medium',
  autonomy_tier        TEXT NOT NULL CHECK (autonomy_tier IN ('L0_READONLY', 'L1A_FILE_IO', 'L1B_SANDBOX_EXEC', 'L2_CONTROLLED')),
  capability_json      TEXT NOT NULL,
  budget_json          TEXT NOT NULL,
  ui_synth_json        TEXT NOT NULL DEFAULT '{}',
  auth_generation      INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_skills (
  skill_id             TEXT PRIMARY KEY,
  bot_id               TEXT REFERENCES bots(bot_id) ON DELETE SET NULL,
  slug                 TEXT NOT NULL UNIQUE,
  title                TEXT NOT NULL,
  file_path_rel        TEXT NOT NULL,
  content_sha256       TEXT NOT NULL,
  required_tools_json  TEXT NOT NULL,
  max_risk_level       TEXT NOT NULL CHECK (max_risk_level IN ('L0', 'L1a', 'L1b', 'L2', 'L3')),
  version              INTEGER NOT NULL DEFAULT 1,
  created_from_job_id  TEXT,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_routines (
  routine_id           TEXT PRIMARY KEY,
  bot_id               TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  skill_id             TEXT REFERENCES bot_skills(skill_id) ON DELETE SET NULL,
  name                 TEXT NOT NULL,
  enabled              INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  paused_reason        TEXT,
  trigger_type         TEXT NOT NULL CHECK (trigger_type IN ('cron', 'fsevents', 'manual', 'handoff')),
  trigger_config_json  TEXT NOT NULL,
  missed_run_policy    TEXT NOT NULL DEFAULT 'coalesce' CHECK (missed_run_policy IN ('skip', 'coalesce', 'run_once')),
  concurrency_policy   TEXT NOT NULL DEFAULT 'forbid' CHECK (concurrency_policy IN ('forbid', 'queue_one', 'replace')),
  prompt_template      TEXT NOT NULL,
  acceptance_template  TEXT,
  last_fired_at        INTEGER,
  next_fire_at         INTEGER,
  auth_generation      INTEGER NOT NULL DEFAULT 1,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS job_runs (
  job_id               TEXT PRIMARY KEY,
  bot_id               TEXT NOT NULL REFERENCES bots(bot_id),
  routine_id           TEXT REFERENCES bot_routines(routine_id) ON DELETE SET NULL,
  parent_job_id        TEXT REFERENCES job_runs(job_id) ON DELETE SET NULL,
  root_job_id          TEXT NOT NULL,
  depth                INTEGER NOT NULL DEFAULT 0 CHECK (typeof(depth) = 'integer' AND depth >= 0 AND depth <= 2),
  thread_id            TEXT,
  trigger_source       TEXT NOT NULL CHECK (trigger_source IN ('desktop_chat', 'routine_cron', 'routine_fsevents', 'cli', 'handoff', 'mobile_pwa')),
  idempotency_key      TEXT UNIQUE,
  status               TEXT NOT NULL CHECK (status IN (
                         'queued', 'running', 'needs_approval', 'needs_verification',
                         'blocked', 'completed', 'failed', 'cancelled', 'expired'
                       )),
  title                TEXT NOT NULL,
  input_prompt         TEXT NOT NULL,
  acceptance_criteria  TEXT,
  objective_digest     TEXT NOT NULL,
  workspace_mode       TEXT NOT NULL CHECK (workspace_mode IN ('none', 'task_folder', 'git_worktree')),
  workspace_path       TEXT,
  git_branch           TEXT,
  checkpoint_json      TEXT,
  auth_generation      INTEGER NOT NULL,
  provider_id          TEXT NOT NULL,
  model_id             TEXT NOT NULL,
  connection_stamp     TEXT,
  account_stamp        TEXT,
  summary_md           TEXT,
  artifacts_json       TEXT NOT NULL DEFAULT '[]',
  error_code           TEXT,
  started_at           INTEGER,
  finished_at          INTEGER,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_job_runs_status_updated ON job_runs(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_bot_created ON job_runs(bot_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_runs_root ON job_runs(root_job_id, depth);

CREATE TABLE IF NOT EXISTS approval_tickets (
  ticket_id            TEXT PRIMARY KEY,
  job_id               TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
  bot_id               TEXT NOT NULL REFERENCES bots(bot_id),
  risk_level           TEXT NOT NULL CHECK (risk_level IN ('L2', 'L3')),
  action_kind          TEXT NOT NULL,
  title                TEXT NOT NULL,
  rationale            TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  payload_sha256       TEXT NOT NULL,
  base_file_sha256     TEXT,
  preview_json         TEXT NOT NULL,
  a2ui_card_json       TEXT,
  options_json         TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'modified', 'expired', 'revoked', 'conflict')),
  decision_token       TEXT NOT NULL UNIQUE,
  decided_option_id    TEXT,
  decided_note         TEXT,
  decided_via          TEXT CHECK (decided_via IN ('desktop', 'mobile_pwa', 'cli', 'system_timeout', 'system_revoke')),
  auth_generation      INTEGER NOT NULL,
  expires_at           INTEGER NOT NULL,
  decided_at           INTEGER,
  created_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_approval_tickets_status_created ON approval_tickets(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_approval_tickets_job ON approval_tickets(job_id, status);

CREATE TABLE IF NOT EXISTS action_executions (
  action_id            TEXT PRIMARY KEY,
  job_id               TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
  ticket_id            TEXT REFERENCES approval_tickets(ticket_id) ON DELETE SET NULL,
  bot_id               TEXT NOT NULL REFERENCES bots(bot_id),
  action_kind          TEXT NOT NULL,
  target_summary       TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  payload_sha256       TEXT NOT NULL,
  external_idem_key    TEXT NOT NULL UNIQUE,
  auth_generation      INTEGER NOT NULL,
  status               TEXT NOT NULL CHECK (status IN (
                         'pending_exec', 'executing', 'confirmed_success',
                         'confirmed_failed', 'outcome_unknown', 'cancelled'
                       )),
  receipt_json         TEXT,
  unknown_reason       TEXT,
  attempt_count        INTEGER NOT NULL DEFAULT 0,
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_exec_job_status ON action_executions(job_id, status);

CREATE TABLE IF NOT EXISTS handoff_edges (
  handoff_id           TEXT PRIMARY KEY,
  from_job_id          TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
  to_job_id            TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
  from_bot_id          TEXT NOT NULL REFERENCES bots(bot_id),
  to_bot_id            TEXT NOT NULL REFERENCES bots(bot_id),
  artifact_manifest    TEXT NOT NULL,
  instructions         TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('dispatched', 'accepted', 'completed', 'failed', 'cancelled')),
  created_at           INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS daemon_events (
  seq                  INTEGER PRIMARY KEY AUTOINCREMENT,
  daemon_epoch         TEXT NOT NULL,
  entity_type          TEXT NOT NULL,
  entity_id            TEXT NOT NULL,
  event_kind           TEXT NOT NULL,
  payload_json         TEXT NOT NULL,
  created_at           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runlog_entries (
  job_id               TEXT PRIMARY KEY REFERENCES job_runs(job_id) ON DELETE CASCADE,
  bot_id               TEXT NOT NULL REFERENCES bots(bot_id),
  trigger_source       TEXT NOT NULL,
  entry_sha256         TEXT NOT NULL,
  written_at           INTEGER NOT NULL
);
CREATE UNIQUE INDEX one_action_per_ticket ON action_executions(ticket_id) WHERE ticket_id IS NOT NULL;
PRAGMA user_version=1;
`;

// Applied once, inside the same BEGIN IMMEDIATE as v1 and its compatibility columns.
export const migrationV2 = `
ALTER TABLE bots ADD COLUMN evo_enabled INTEGER NOT NULL DEFAULT 0 CHECK (evo_enabled IN (0,1));
CREATE TABLE harness_trials (
  trial_id            TEXT PRIMARY KEY,
  root_job_id         TEXT NOT NULL UNIQUE REFERENCES job_runs(job_id) ON DELETE CASCADE,
  bot_id              TEXT NOT NULL REFERENCES bots(bot_id),
  mode                TEXT NOT NULL CHECK (mode IN ('parallel','sequential')),
  budget_k            INTEGER NOT NULL CHECK (typeof(budget_k)='integer' AND budget_k BETWEEN 1 AND 2),
  status              TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  ref_job_id          TEXT REFERENCES job_runs(job_id) ON DELETE SET NULL,
  candidate_ids_json  TEXT NOT NULL CHECK (json_valid(candidate_ids_json) AND json_type(candidate_ids_json)='array'),
  contrast_summary_md TEXT,
  adopted_variant     TEXT CHECK (adopted_variant IN ('reference','general','domain','combined')),
  proposal_ticket_id  TEXT REFERENCES approval_tickets(ticket_id) ON DELETE SET NULL,
  composed_md         TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX trial_bot_recent ON harness_trials(bot_id,created_at DESC);
CREATE INDEX trial_status ON harness_trials(status);
PRAGMA user_version=2;
`;

// Existing proofs cover deterministic trials. Never infer consent from an old row.
export const migrationV3 = `
ALTER TABLE harness_trials ADD COLUMN engine TEXT NOT NULL DEFAULT 'deterministic'
  CHECK (engine IN ('deterministic','model'));
ALTER TABLE harness_trials ADD COLUMN authorization_ticket_id TEXT REFERENCES approval_tickets(ticket_id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS one_model_turn
  ON action_executions(job_id,json_extract(payload_json,'$.phase')) WHERE action_kind='harness.model';
PRAGMA user_version=3;
`;

// Preserve UUIDs, including historical trials. Rowids alone can change during VACUUM.
export const migrationV4 = `
CREATE TABLE IF NOT EXISTS workbench_settings (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1), bots_root TEXT NOT NULL DEFAULT '',
 gemini_path TEXT NOT NULL DEFAULT '', auth_mode TEXT NOT NULL DEFAULT 'login'
 CHECK(auth_mode IN ('login','environment','keychain'))
);
INSERT OR IGNORE INTO workbench_settings(singleton) VALUES(1);
CREATE TABLE IF NOT EXISTS bot_folders (
 bot_id TEXT PRIMARY KEY REFERENCES bots(bot_id) ON DELETE CASCADE, parent TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_numbers (
 number INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL UNIQUE REFERENCES job_runs(job_id) ON DELETE CASCADE,
 previous_id TEXT REFERENCES job_runs(job_id), message TEXT
);
INSERT OR IGNORE INTO task_numbers(job_id) SELECT job_id FROM job_runs ORDER BY rowid;
CREATE TRIGGER IF NOT EXISTS assign_task_number AFTER INSERT ON job_runs
BEGIN INSERT INTO task_numbers(job_id) VALUES(NEW.job_id); END;
CREATE TABLE IF NOT EXISTS task_links (
 upstream TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
 downstream TEXT NOT NULL REFERENCES job_runs(job_id) ON DELETE CASCADE,
 CHECK(upstream<>downstream), PRIMARY KEY(upstream,downstream)
);
CREATE INDEX IF NOT EXISTS links_to ON task_links(downstream);
PRAGMA user_version=4;
`;

// v4 had no trustworthy effort snapshot. Preserve historical evidence exactly,
// including NULL for the old effort. Do not guess from today's Bot settings.
export function migrateV5(s: BotStore, now: number) {
  if (!s.get("SELECT 1 FROM pragma_table_info('job_runs') WHERE name='thinking_level'"))
    s.db.exec(
      "ALTER TABLE job_runs ADD COLUMN thinking_level TEXT CHECK(thinking_level IN ('low','medium','high','xhigh','default'))",
    );
  if (!s.get("SELECT 1 FROM pragma_table_info('task_numbers') WHERE name='body_only'"))
    s.db.exec(
      "ALTER TABLE task_numbers ADD COLUMN body_only INTEGER NOT NULL DEFAULT 0 CHECK(body_only IN (0,1))",
    );
  if (!s.get("SELECT 1 FROM pragma_table_info('task_numbers') WHERE name='requested_effort'"))
    s.db.exec("ALTER TABLE task_numbers ADD COLUMN requested_effort TEXT");
  s.db.exec(orderMigration);
  s.db.exec(`CREATE TABLE IF NOT EXISTS bot_creations (
    request_key TEXT PRIMARY KEY,bot_id TEXT NOT NULL REFERENCES bots(bot_id),fingerprint TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS immutable_model BEFORE UPDATE OF provider_id,model_id ON bots
    WHEN NEW.provider_id <> OLD.provider_id OR NEW.model_id <> OLD.model_id
    BEGIN SELECT RAISE(ABORT,'identity'); END;`);
  const retired = "provider_id NOT IN ('codex','antigravity')";
  const unverified =
    "thinking_level IS NULL AND (status='queued' OR EXISTS(SELECT 1 FROM approval_tickets a WHERE a.job_id=job_runs.job_id AND a.action_kind IN ('provider.send','harness.authorize')))";
  s.run(`UPDATE bots SET auto_trigger_enabled=0,evo_enabled=0 WHERE ${retired}`);
  s.run(
    `UPDATE bot_routines SET enabled=0,paused_reason='revoked' WHERE bot_id IN (SELECT bot_id FROM bots WHERE ${retired})`,
  );
  s.run(
    `UPDATE job_runs SET status='blocked',error_code='binding',updated_at=? WHERE status IN ('queued','needs_approval','running')
    AND (${retired} OR (${unverified})) AND NOT EXISTS(SELECT 1 FROM action_executions a WHERE a.job_id=job_runs.job_id AND a.status IN ('executing','outcome_unknown','confirmed_success','confirmed_failed'))`,
    now,
  );
  s.run(
    "UPDATE approval_tickets SET status='revoked',decided_at=?,decided_via='system_revoke' WHERE status='pending' AND job_id IN (SELECT job_id FROM job_runs WHERE status='blocked' AND error_code='binding')",
    now,
  );
  s.run(
    "UPDATE action_executions SET status='cancelled',updated_at=? WHERE status='pending_exec' AND job_id IN (SELECT job_id FROM job_runs WHERE status='blocked' AND error_code='binding')",
    now,
  );
  s.db.exec("PRAGMA user_version=5");
}

// A v4 model trial may already have been blocked by an earlier v5 open.
// Only a system-revoked, never approved trial with no execution ledger is safe
// to close. Ambiguous or started actions remain owned by normal recovery.
export function closeRevokedTrials(s: BotStore, now: number, epoch: string) {
  const rows = s.all<{ trial_id: string; root_job_id: string }>(
    `SELECT t.trial_id, t.root_job_id FROM harness_trials t
       JOIN job_runs r ON r.job_id=t.root_job_id AND r.bot_id=t.bot_id
       WHERE t.engine='model' AND t.status='queued' AND t.authorization_ticket_id IS NULL
       AND r.status='blocked' AND r.error_code='binding' AND r.thinking_level IS NULL
       AND r.root_job_id=r.job_id AND r.parent_job_id IS NULL
       AND EXISTS(SELECT 1 FROM approval_tickets a WHERE a.job_id=r.job_id AND a.bot_id=t.bot_id
         AND a.action_kind='harness.authorize' AND a.status='revoked'
         AND a.decided_via='system_revoke' AND a.decided_option_id IS NULL)
       AND NOT EXISTS(SELECT 1 FROM job_runs j WHERE j.root_job_id=r.job_id AND (
         j.bot_id!=r.bot_id OR j.status NOT IN ('queued','blocked') OR j.summary_md IS NOT NULL
         OR j.finished_at IS NOT NULL OR j.thinking_level IS NOT NULL
         OR EXISTS(SELECT 1 FROM action_executions a WHERE a.job_id=j.job_id)
         OR EXISTS(SELECT 1 FROM approval_tickets a WHERE a.job_id=j.job_id
            AND (a.job_id!=r.job_id OR a.status!='revoked' OR a.decided_via IS NOT 'system_revoke'
            OR a.decided_option_id IS NOT NULL OR a.action_kind!='harness.authorize'))))`,
  );
  for (const trial of rows) {
    const jobs = s.all<{ job_id: string }>(
      "SELECT job_id FROM job_runs WHERE root_job_id=? ORDER BY depth,rowid",
      trial.root_job_id,
    );
    s.run(
      "UPDATE job_runs SET status='cancelled',updated_at=?,finished_at=? WHERE root_job_id=?",
      now,
      now,
      trial.root_job_id,
    );
    s.run(
      "UPDATE harness_trials SET status='cancelled',updated_at=? WHERE trial_id=?",
      now,
      trial.trial_id,
    );
    for (const job of jobs) s.event("job", job.job_id, "cancelled", now, epoch);
    s.event("harness_trial", trial.trial_id, "cancelled", now, epoch);
  }
}

// Project metadata shares the approval/receipt transaction. An attempt is
// immutable once it has a job. A new round never rewrites its predecessors.
export const migrationV7 = `
CREATE TABLE project_runs(
 root TEXT PRIMARY KEY REFERENCES job_runs(job_id), state TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1, round INTEGER NOT NULL DEFAULT 1 CHECK(round BETWEEN 1 AND 2),
 paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)), issue TEXT NOT NULL DEFAULT '',
 config TEXT NOT NULL CHECK(json_valid(config)), updated INTEGER NOT NULL
);
CREATE INDEX project_active ON project_runs(updated) WHERE state NOT IN ('completed','failed','cancelled');
CREATE TABLE project_plans(
 root TEXT NOT NULL REFERENCES project_runs(root), version INTEGER NOT NULL,
 body TEXT NOT NULL CHECK(json_valid(body)), digest TEXT NOT NULL, PRIMARY KEY(root,version)
);
CREATE TABLE project_steps(
 root TEXT NOT NULL REFERENCES project_runs(root), round INTEGER NOT NULL, role TEXT NOT NULL,
 bot TEXT NOT NULL REFERENCES bots(bot_id), job TEXT UNIQUE REFERENCES job_runs(job_id),
 delivery TEXT UNIQUE REFERENCES form_deliveries(id), edge TEXT REFERENCES card_edges(edge_id),
 attempt INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL, candidate TEXT, preview TEXT,
 PRIMARY KEY(root,round,role,attempt)
);
CREATE INDEX project_owner ON project_steps(bot,root);
CREATE INDEX project_routes ON project_steps(edge);
CREATE INDEX project_recent ON project_runs(state IN ('completed','cancelled','failed'),updated DESC);
CREATE INDEX project_jobs ON job_runs(root_job_id,status);
CREATE TABLE project_inputs(
 root TEXT NOT NULL REFERENCES project_runs(root), round INTEGER NOT NULL, consumer TEXT NOT NULL,
 source TEXT NOT NULL REFERENCES job_runs(job_id), bot TEXT NOT NULL REFERENCES bots(bot_id),
 generation INTEGER NOT NULL, evidence TEXT NOT NULL, edge TEXT, edge_rev INTEGER,
 PRIMARY KEY(root,round,consumer,source)
);
CREATE INDEX project_sources ON project_inputs(source,root);
CREATE INDEX project_edges ON project_inputs(edge,root);
CREATE INDEX project_senders ON project_inputs(bot,root);
CREATE TABLE project_findings(
 root TEXT NOT NULL REFERENCES project_runs(root), round INTEGER NOT NULL, issue TEXT NOT NULL,
 owner TEXT NOT NULL, severity TEXT NOT NULL, finding TEXT NOT NULL, review TEXT NOT NULL REFERENCES job_runs(job_id),
 PRIMARY KEY(root,round,issue)
);
CREATE TABLE project_decisions(
 key TEXT PRIMARY KEY, root TEXT NOT NULL REFERENCES project_runs(root), revision INTEGER NOT NULL,
 choice TEXT NOT NULL, digest TEXT NOT NULL, created INTEGER NOT NULL
);
CREATE INDEX project_history ON project_decisions(root,revision);
`;
