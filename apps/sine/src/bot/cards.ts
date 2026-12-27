import { editableBot } from "./domain.ts";
import { invalid, need, protocolUUID, text } from "./guards.ts";
import { NodeCrypto } from "./platform.ts";
import type { BotStore } from "./store.ts";

export const cardsMigration: string = `
CREATE TABLE IF NOT EXISTS task_cards (
  card_id     TEXT PRIMARY KEY,
  bot_id      TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  label       TEXT NOT NULL DEFAULT '',
  instruction TEXT NOT NULL DEFAULT '',
  revision    INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
  next_round  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(next_round) = 'integer' AND next_round >= 0),
  short_id    TEXT UNIQUE NOT NULL,
  position    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_cards_bot_pos ON task_cards(bot_id, position);

CREATE TABLE IF NOT EXISTS card_sequences (
  prefix TEXT PRIMARY KEY,
  value  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(value) = 'integer' AND value >= 0)
);
INSERT OR IGNORE INTO card_sequences(prefix, value) VALUES ('C', 0);

CREATE TABLE IF NOT EXISTS card_attempts (
  job_id     TEXT PRIMARY KEY REFERENCES job_runs(job_id) ON DELETE CASCADE,
  card_id    TEXT NOT NULL REFERENCES task_cards(card_id) ON DELETE CASCADE,
  round_no   INTEGER NOT NULL CHECK (typeof(round_no) = 'integer' AND round_no >= 0),
  attempt_no INTEGER NOT NULL CHECK (typeof(attempt_no) = 'integer' AND attempt_no >= 0),
  UNIQUE (card_id, round_no, attempt_no)
);
CREATE INDEX IF NOT EXISTS idx_card_attempts_card_latest
  ON card_attempts(card_id, round_no DESC, attempt_no DESC);

CREATE TABLE IF NOT EXISTS card_edges (
  edge_id     TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL REFERENCES task_cards(card_id) ON DELETE CASCADE,
  target_id   TEXT NOT NULL REFERENCES task_cards(card_id) ON DELETE CASCADE,
  mode        TEXT NOT NULL,
  enabled     INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision    INTEGER NOT NULL DEFAULT 1 CHECK (typeof(revision) = 'integer' AND revision >= 1),
  auto_submit INTEGER NOT NULL DEFAULT 0 CHECK (auto_submit IN (0, 1)),
  source_gen  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(source_gen) = 'integer' AND source_gen >= 0),
  target_gen  INTEGER NOT NULL DEFAULT 0 CHECK (typeof(target_gen) = 'integer' AND target_gen >= 0),
  CHECK (source_id <> target_id)
);
CREATE INDEX IF NOT EXISTS idx_card_edges_source ON card_edges(source_id, enabled);
CREATE INDEX IF NOT EXISTS idx_card_edges_target ON card_edges(target_id, enabled);
CREATE UNIQUE INDEX IF NOT EXISTS idx_card_edges_active_pair
  ON card_edges(source_id, target_id) WHERE enabled = 1;
`;

function runTx<T>(s: BotStore, fn: () => T): T {
  return s.db.isTransaction ? fn() : s.tx(fn);
}

function nextReceiverShortId(s: BotStore): string {
  s.run(
    `INSERT INTO card_sequences(prefix, value) VALUES ('C', 1)
     ON CONFLICT(prefix) DO UPDATE SET value = value + 1`,
  );
  const row = s.get<{ value: number }>("SELECT value FROM card_sequences WHERE prefix = 'C'");
  need(row && Number.isSafeInteger(row.value) && row.value >= 1, invalid);
  return `C-${String(row.value).padStart(3, "0")}`;
}

export function migrateCards(s: BotStore): void {
  runTx(s, () => {
    s.db.exec(cardsMigration);

    s.db.exec(`
      INSERT OR IGNORE INTO task_cards(
        card_id, bot_id, label, instruction, revision, next_round, short_id, position
      )
      SELECT
        o.job_id,
        o.bot_id,
        '',
        '',
        1,
        1,
        printf('#T-%03d', n.number),
        o.position
      FROM task_order o
      JOIN job_runs j ON j.job_id = o.job_id
      JOIN task_numbers n ON n.job_id = o.job_id
      WHERE NOT EXISTS (SELECT 1 FROM card_attempts a WHERE a.job_id = o.job_id)
      ORDER BY o.bot_id ASC, o.position ASC, o.job_id ASC;

      INSERT OR IGNORE INTO card_attempts(job_id, card_id, round_no, attempt_no)
      SELECT c.card_id, c.card_id, 0, 1
      FROM task_cards c
      JOIN job_runs j ON j.job_id = c.card_id
      WHERE NOT EXISTS (SELECT 1 FROM card_attempts a WHERE a.job_id = c.card_id);

      CREATE TRIGGER IF NOT EXISTS init_task_card AFTER INSERT ON task_order
      BEGIN
        INSERT OR IGNORE INTO task_cards(
          card_id, bot_id, label, instruction, revision, next_round, short_id, position
        )
        SELECT
          NEW.job_id,
          NEW.bot_id,
          '',
          '',
          1,
          1,
          printf('#T-%03d', n.number),
          COALESCE(
            (SELECT MAX(c.position) + 1 FROM task_cards c WHERE c.bot_id = NEW.bot_id),
            NEW.position
          )
        FROM job_runs j
        JOIN task_numbers n ON n.job_id = j.job_id
        WHERE j.job_id = NEW.job_id
          AND NOT EXISTS (SELECT 1 FROM card_attempts a WHERE a.job_id = NEW.job_id);

        INSERT OR IGNORE INTO card_attempts(job_id, card_id, round_no, attempt_no)
        SELECT NEW.job_id, NEW.job_id, 0, 1
        WHERE EXISTS (SELECT 1 FROM task_cards c WHERE c.card_id = NEW.job_id)
          AND NOT EXISTS (SELECT 1 FROM card_attempts a WHERE a.job_id = NEW.job_id);
      END;

      PRAGMA user_version=6;
    `);
  });
}

export function createReceiver(
  s: BotStore,
  botId: string,
  label: string,
  instruction: string,
): string {
  need(protocolUUID(botId), invalid);
  need(typeof label === "string" && !/[\x00-\x1f]/u.test(label), invalid);
  need(typeof instruction === "string" && !instruction.includes("\0"), invalid);

  const normalizedLabel = label.trim().length === 0 ? "" : text(label, 120);
  const normalizedInstruction =
    instruction.trim().length === 0 ? "" : text(instruction, 4096, true);

  return runTx(s, () => {
    need(editableBot(s, botId).status !== "archived", invalid);
    const cardId = NodeCrypto.randomUUID();
    const shortId = nextReceiverShortId(s);
    const pos =
      s.get<{ next_pos: number }>(
        "SELECT COALESCE(MAX(position) + 1, 1) AS next_pos FROM task_cards WHERE bot_id = ?",
        botId,
      )?.next_pos ?? 1;

    s.run(
      `INSERT INTO task_cards(
         card_id, bot_id, label, instruction, revision, next_round, short_id, position
       ) VALUES (?, ?, ?, ?, 1, 0, ?, ?)`,
      cardId,
      botId,
      normalizedLabel,
      normalizedInstruction,
      shortId,
      pos,
    );
    s.run(
      `INSERT INTO task_order_revisions(bot_id,revision) VALUES(?,1)
      ON CONFLICT(bot_id) DO UPDATE SET revision=revision+1`,
      botId,
    );
    return cardId;
  });
}

export function bindAttempt(
  s: BotStore,
  cardId: string,
  jobId: string,
  roundNo: number,
  attemptNo: number,
): void {
  need(protocolUUID(cardId) && protocolUUID(jobId), invalid);
  need(Number.isSafeInteger(roundNo) && roundNo >= 0, invalid);
  need(Number.isSafeInteger(attemptNo) && attemptNo >= 0, invalid);

  runTx(s, () => {
    const card = s.get<{ card_id: string; bot_id: string; next_round: number }>(
      "SELECT card_id, bot_id, next_round FROM task_cards WHERE card_id = ?",
      cardId,
    );
    need(card, invalid);

    const job = s.get<{ job_id: string; bot_id: string }>(
      "SELECT job_id, bot_id FROM job_runs WHERE job_id = ?",
      jobId,
    );
    need(job && job.bot_id === card.bot_id, invalid);

    const existingForJob = s.get<{ card_id: string; round_no: number; attempt_no: number }>(
      "SELECT card_id, round_no, attempt_no FROM card_attempts WHERE job_id = ?",
      jobId,
    );

    if (
      existingForJob &&
      existingForJob.card_id === cardId &&
      existingForJob.round_no === roundNo &&
      existingForJob.attempt_no === attemptNo
    ) {
      if (jobId !== cardId) {
        need(
          !s.get(
            "SELECT 1 FROM card_edges WHERE source_id = ? OR target_id = ? LIMIT 1",
            jobId,
            jobId,
          ),
          invalid,
        );
        need(
          !s.get(
            "SELECT 1 FROM card_attempts WHERE card_id = ? AND job_id != ? LIMIT 1",
            jobId,
            jobId,
          ),
          invalid,
        );
        s.run("DELETE FROM task_order WHERE job_id = ?", jobId);
        s.run("DELETE FROM task_cards WHERE card_id = ?", jobId);
      }
      return;
    }

    if (existingForJob && existingForJob.card_id !== jobId) {
      need(false, invalid);
    }

    if (jobId !== cardId) {
      need(
        !s.get(
          "SELECT 1 FROM card_edges WHERE source_id = ? OR target_id = ? LIMIT 1",
          jobId,
          jobId,
        ),
        invalid,
      );
      need(
        !s.get(
          "SELECT 1 FROM card_attempts WHERE card_id = ? AND job_id != ? LIMIT 1",
          jobId,
          jobId,
        ),
        invalid,
      );
    }

    const slotTaken = s.get<{ job_id: string }>(
      "SELECT job_id FROM card_attempts WHERE card_id = ? AND round_no = ? AND attempt_no = ?",
      cardId,
      roundNo,
      attemptNo,
    );
    need(!slotTaken, invalid);

    if (existingForJob) {
      s.run(
        "UPDATE card_attempts SET card_id = ?, round_no = ?, attempt_no = ? WHERE job_id = ?",
        cardId,
        roundNo,
        attemptNo,
        jobId,
      );
    } else {
      s.run(
        "INSERT INTO card_attempts(job_id, card_id, round_no, attempt_no) VALUES (?, ?, ?, ?)",
        jobId,
        cardId,
        roundNo,
        attemptNo,
      );
    }

    if (roundNo >= card.next_round) {
      s.run("UPDATE task_cards SET next_round = ? WHERE card_id = ?", roundNo + 1, cardId);
    }

    if (jobId !== cardId) {
      s.run("DELETE FROM task_order WHERE job_id = ?", jobId);
      s.run("DELETE FROM task_cards WHERE card_id = ?", jobId);
    }
  });
}
