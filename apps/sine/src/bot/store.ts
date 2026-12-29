import { cleanupSchema } from "./retiredCleanup.ts";
import { draftSchema } from "./draftCards.ts";
import { attachmentSchema } from "./attachments.ts";
import { migrateCards } from "./cards.ts";
import { evidenceSchema } from "./deliveryEvidence.ts";
import { deliverySchema } from "./forms.ts";
import { NodeSqlite, NodeCrypto, NodeFS, NodePath } from "./platform.ts";
import { assertSafeStoreFile, badFolder, directory, invalid, need } from "./guards.ts";
import { privateDirectoryId } from "./files.ts";
import {
  migrationV7,
  migrationV1,
  migrationV2,
  migrationV3,
  migrationV4,
  migrateV5,
  closeRevokedTrials,
} from "./migration.ts";

export class BotStore {
  onEnd?: (id: string, status: string, now: number) => void;
  private rollbacks: Array<() => void> = [];
  private committed: Array<() => void> = [];
  onRollback(callback: () => void) {
    need(this.db.isTransaction, invalid);
    this.rollbacks.push(callback);
  }
  afterCommit(callback: () => void) {
    need(this.db.isTransaction, invalid);
    this.committed.push(callback);
  }
  readonly listeners = new Set<() => void>();
  private dirty = false;
  readonly db: NodeSqlite.DatabaseSync;
  readonly root: string;
  readonly epoch: string;
  constructor(home: string, clock = Date.now, build = "") {
    this.root = directory(home, "sine-daemon");
    const file = NodePath.join(this.root, "sine-daemon.sqlite");
    const checkFiles = () => {
      for (const path of [file, file + "-wal", file + "-shm", file + "-journal"]) {
        const stat = assertSafeStoreFile(path, badFolder);
        if (stat) {
          need(stat.uid === process.getuid?.(), badFolder);
          if ((stat.mode & 0o7777) !== 0o600) NodeFS.chmodSync(path, 0o600);
        }
      }
    };
    checkFiles();
    if (!assertSafeStoreFile(file, badFolder)) NodeFS.closeSync(NodeFS.openSync(file, "wx", 0o600));
    const db = (this.db = new NodeSqlite.DatabaseSync(file));
    try {
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;",
      );
      this.epoch = this.tx(() => {
        const version = db.prepare("PRAGMA user_version").get()?.user_version;
        if (version === 0) {
          db.exec(migrationV1);
          const epoch = NodeCrypto.randomUUID();
          db.prepare(
            "INSERT INTO daemon_events(daemon_epoch,entity_type,entity_id,event_kind,payload_json,created_at) VALUES (?,'database',?,'created','{}',?)",
          ).run(epoch, epoch, clock());
        }
        need(
          version === 0 ||
            version === 1 ||
            version === 2 ||
            version === 3 ||
            version === 4 ||
            version === 5 ||
            version === 6 ||
            version === 7 ||
            version === 8,
          "任务库版本不兼容，已停止写入。",
        );
        if (!this.get("SELECT 1 FROM pragma_table_info('job_runs') WHERE name='scope_json'"))
          db.exec("ALTER TABLE job_runs ADD COLUMN scope_json TEXT NOT NULL DEFAULT '{}'");
        if (!this.get("SELECT 1 FROM pragma_table_info('job_runs') WHERE name='workspace_pin'"))
          db.exec(
            "ALTER TABLE job_runs ADD COLUMN workspace_pin TEXT; ALTER TABLE job_runs ADD COLUMN workspace_release TEXT;",
          );
        if (!this.get("SELECT 1 FROM pragma_table_info('bots') WHERE name='vault_identity'"))
          db.exec("ALTER TABLE bots ADD COLUMN vault_identity TEXT");
        db.exec(`CREATE INDEX IF NOT EXISTS job_children ON job_runs(parent_job_id);
          CREATE INDEX IF NOT EXISTS job_recent ON job_runs(updated_at);
          CREATE INDEX IF NOT EXISTS job_thread ON job_runs(thread_id);
          CREATE INDEX IF NOT EXISTS receipt_thread ON action_executions(json_extract(receipt_json,'$.id'))
            WHERE action_kind='provider.send' AND status='confirmed_success' AND json_extract(receipt_json,'$.via') IS NULL;
          CREATE INDEX IF NOT EXISTS handoff_recent ON handoff_edges(updated_at);
          CREATE INDEX IF NOT EXISTS handoff_status ON handoff_edges(status);
          CREATE UNIQUE INDEX IF NOT EXISTS bot_vault_owner ON bots(vault_dir_rel COLLATE NOCASE);
          CREATE TRIGGER IF NOT EXISTS immutable_bot_vault BEFORE UPDATE OF vault_dir_rel ON bots
          WHEN OLD.vault_dir_rel != NEW.vault_dir_rel BEGIN SELECT RAISE(ABORT,'vault'); END;`);
        if (version < 2) db.exec(migrationV2);
        if (version < 3) db.exec(migrationV3);
        if (version < 4) db.exec(migrationV4);
        if (version < 5) migrateV5(this, clock());
        if (version < 6) {
          if (!this.get("SELECT 1 FROM pragma_table_info('bots') WHERE name='role'")) {
            db.exec(`ALTER TABLE bots ADD COLUMN role TEXT NOT NULL DEFAULT 'standard' CHECK(role IN ('standard','worker'));
              CREATE TRIGGER immutable_role BEFORE UPDATE OF role ON bots WHEN NEW.role<>OLD.role
              BEGIN SELECT RAISE(ABORT,'role'); END;`);
          }
          migrateCards(this);
          db.exec("PRAGMA user_version=6");
          db.exec(attachmentSchema);
          if (!this.get("SELECT 1 FROM sqlite_schema WHERE name='form_submissions'"))
            db.exec(deliverySchema);
          need(!this.get("PRAGMA foreign_key_check"), invalid);
        }
        db.exec(evidenceSchema);
        if (version < 7) {
          db.exec(migrationV7);
          need(!this.get("PRAGMA foreign_key_check"), invalid);
          db.exec("PRAGMA user_version=7");
        }
        if (version < 8) {
          db.exec(cleanupSchema);
          db.exec(draftSchema);
          db.exec(`
            CREATE TABLE IF NOT EXISTS agent_commands (
              request_hash TEXT PRIMARY KEY CHECK(length(request_hash)=64),
              actor TEXT NOT NULL, operation TEXT NOT NULL, fingerprint TEXT NOT NULL,
              state TEXT NOT NULL CHECK(state IN ('claimed','completed','rejected')),
              created_at INTEGER NOT NULL
            );
            UPDATE bots SET auto_trigger_enabled=0,evo_enabled=0
              WHERE status='archived' AND (auto_trigger_enabled<>0 OR evo_enabled<>0);
            UPDATE bot_routines SET enabled=0,paused_reason='revoked'
              WHERE enabled<>0 AND bot_id IN (SELECT bot_id FROM bots WHERE status='archived');
          `);
          need(!this.get("PRAGMA foreign_key_check"), invalid);
          db.exec("PRAGMA user_version=8");
        }
        const epoch = db
          .prepare("SELECT daemon_epoch FROM daemon_events ORDER BY seq DESC LIMIT 1")
          .get()?.daemon_epoch;
        need(typeof epoch === "string", invalid);
        closeRevokedTrials(this, clock(), epoch);
        if (!build) return epoch;
        need(/^[a-f0-9]{64}$/u.test(build), invalid);
        const previous = this.get<{ entity_id: string }>(
          "SELECT entity_id FROM daemon_events WHERE entity_type='runtime' ORDER BY seq DESC LIMIT 1",
        );
        if (previous?.entity_id === build) return epoch;
        const rotated = NodeCrypto.randomUUID();
        this.run("DELETE FROM daemon_events");
        this.run(
          "INSERT INTO daemon_events(daemon_epoch,entity_type,entity_id,event_kind,payload_json,created_at) VALUES(?,'runtime',?,'opened','{}',?)",
          rotated,
          build,
          clock(),
        );
        return rotated;
      });
      checkFiles();
    } catch (error) {
      db.close();
      throw error;
    }
  }
  settings() {
    return this.get<{ bots_root: string }>(
      "SELECT bots_root FROM workbench_settings WHERE singleton=1",
    )!;
  }
  ownsVault(path: string) {
    const b = this.get<{ bot_id: string; vault_dir_rel: string; vault_identity: string | null }>(
      "SELECT bot_id,vault_dir_rel,vault_identity FROM bots WHERE vault_dir_rel=?",
      NodePath.basename(path),
    );
    return !!b?.vault_identity && this.vault(b) === path;
  }
  createVault(id: string, slug: string, parent = this.root) {
    need(this.db.isTransaction && !this.get("SELECT 1 FROM bots WHERE slug=?", slug), invalid);
    // An existing directory (including an orphan left by a legacy rename) is
    // never evidence that the new bot owns it, even under the same system UID.
    const reserved =
      this.get("SELECT 1 FROM bots WHERE vault_dir_rel=? COLLATE NOCASE", slug) ||
      NodeFS.lstatSync(NodePath.join(parent, slug), { throwIfNoEntry: false });
    const name = reserved ? id : slug;
    const root = NodePath.join(parent, name);
    NodeFS.mkdirSync(root, { mode: 0o700 });
    const identity = privateDirectoryId(root);
    this.rollbacks.push(() => {
      // Never recurse: a user file, replaced inode or symlink prevents cleanup.
      if (privateDirectoryId(root) === identity) NodeFS.rmdirSync(root);
    });
    return { name, identity };
  }
  vault(b: { bot_id: string; vault_dir_rel: string; vault_identity: string | null }) {
    need(/^[a-z0-9][a-z0-9_-]*$/u.test(b.vault_dir_rel), badFolder);
    const parent = this.get<{ parent: string }>(
      "SELECT parent FROM bot_folders WHERE bot_id=?",
      b.bot_id,
    )?.parent;
    if (parent)
      need(!!b.vault_identity && NodeFS.realpathSync.native(parent) === parent, badFolder);
    const root = NodePath.join(parent ?? this.root, b.vault_dir_rel);
    if (!b.vault_identity) {
      const adopt = () => {
        // Existing v1 stores did not pin the directory. Refuse mixed legacy histories.
        need(
          !this.get(
            "SELECT 1 FROM job_runs WHERE bot_id<>? AND workspace_path=?||'/'||job_id LIMIT 1",
            b.bot_id,
            root,
          ),
          badFolder,
        );
        if (!NodeFS.lstatSync(root, { throwIfNoEntry: false }))
          NodeFS.mkdirSync(root, { mode: 0o700 });
        const identity = privateDirectoryId(root);
        this.run(
          "UPDATE bots SET vault_identity=? WHERE bot_id=? AND vault_identity IS NULL",
          identity,
          b.bot_id,
        );
        need(
          this.get("SELECT 1 FROM bots WHERE bot_id=? AND vault_identity=?", b.bot_id, identity),
          badFolder,
        );
      };
      if (this.db.isTransaction) adopt();
      else this.tx(adopt);
    } else need(privateDirectoryId(root) === b.vault_identity, badFolder);
    return root;
  }
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    this.dirty = false;
    let result: T;
    try {
      result = fn();
      need(!(result instanceof Promise), invalid);
      this.db.exec("COMMIT");
      this.rollbacks = [];
    } catch (error) {
      this.committed = [];
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      for (const rollback of this.rollbacks.splice(0).reverse()) {
        try {
          rollback();
        } catch {
          /* Keep files on any uncertainty. */
        }
      }
      throw error;
    }
    // Notification failure after commit cannot roll back a durable approval.
    const dirty = this.dirty;
    for (const action of this.committed.splice(0)) {
      try {
        action();
      } catch {
        /* Durable state wins; remaining workers must still be released. */
      }
    }
    if (dirty)
      for (const listener of this.listeners) {
        try {
          listener();
        } catch {
          this.listeners.delete(listener);
        }
      }
    return result;
  }
  get<T>(sql: string, ...args: NodeSqlite.SQLInputValue[]) {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }
  all<T>(sql: string, ...args: NodeSqlite.SQLInputValue[]) {
    return this.db.prepare(sql).all(...args) as T[];
  }
  run(sql: string, ...args: NodeSqlite.SQLInputValue[]) {
    return this.db.prepare(sql).run(...args).changes;
  }
  event(entity: string, id: string, kind: string, now: number, epoch = this.epoch) {
    need(this.db.isTransaction, invalid);
    this.dirty = true;
    this.run(
      "INSERT INTO daemon_events(daemon_epoch,entity_type,entity_id,event_kind,payload_json,created_at) VALUES(?,?,?,?,'{}',?)",
      epoch,
      entity,
      id,
      kind,
      now,
    );
    this.run(
      "DELETE FROM daemon_events WHERE entity_type!='runtime' AND seq <= last_insert_rowid()-1024",
    );
  }
  cursor() {
    const row = this.get<{ seq: number }>("SELECT max(seq) seq FROM daemon_events");
    need(row && Number.isSafeInteger(row.seq), invalid);
    return { daemon_epoch: this.epoch, cursor_seq: row.seq };
  }
  events({ daemon_epoch, after_seq }: { daemon_epoch: string; after_seq: number }) {
    const head = this.cursor();
    const events = this.all<{
      seq: number;
      entity_type: string;
      entity_id: string;
      event_kind: string;
    }>(
      "SELECT seq,entity_type,entity_id,event_kind FROM daemon_events WHERE daemon_epoch=? AND seq>? ORDER BY seq",
      this.epoch,
      after_seq,
    );
    const reset =
      daemon_epoch !== this.epoch ||
      !Number.isSafeInteger(after_seq) ||
      after_seq < 0 ||
      head.cursor_seq - after_seq !== events.length;
    return { ...head, resync_required: reset, events: reset ? [] : events };
  }
  checkpoint() {
    const row = this.get<{ busy: number; log: number }>("PRAGMA wal_checkpoint(TRUNCATE)");
    need(row?.busy === 0 && row.log === 0, "任务库同步未完成。");
  }
}
