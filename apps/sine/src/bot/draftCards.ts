import { createReceiver } from "./cards.ts";
import { editableBot } from "./domain.ts";
import { hash, invalid, need, protocolUUID, stale, text } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { BotStore } from "./store.ts";

export const draftSchema = `
CREATE TABLE IF NOT EXISTS draft_cards (
  card_id      TEXT PRIMARY KEY REFERENCES task_cards(card_id) ON DELETE CASCADE,
  bot_id       TEXT NOT NULL REFERENCES bots(bot_id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('manual', 'receiver')),
  card_version INTEGER NOT NULL DEFAULT 1 CHECK (typeof(card_version) = 'integer' AND card_version >= 1),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_draft_cards_bot ON draft_cards(bot_id);
CREATE TRIGGER IF NOT EXISTS immutable_draft_card_identity
BEFORE UPDATE OF card_id, bot_id, kind ON draft_cards
WHEN NEW.card_id <> OLD.card_id OR NEW.bot_id <> OLD.bot_id OR NEW.kind <> OLD.kind
BEGIN SELECT RAISE(ABORT, 'card_identity'); END;

CREATE TABLE IF NOT EXISTS card_creations (
  request_key TEXT PRIMARY KEY,
  card_id     TEXT NOT NULL UNIQUE REFERENCES task_cards(card_id) ON DELETE CASCADE,
  fingerprint TEXT NOT NULL
);
`;

export type CardKind = "manual" | "receiver";

export type CreateCardInput = {
  botId: string;
  generation: number;
  key: string;
  kind: CardKind;
  label: string;
  instruction: string;
};

export type UpdateCardInput = {
  botId: string;
  generation: number;
  cardId: string;
  cardVersion: number;
  label: string;
  instruction: string;
};

export function isProjectCard(s: BotStore, cardId: string): boolean {
  return Boolean(
    s.get(
      `SELECT 1 FROM project_steps WHERE job=?
       UNION ALL SELECT 1 FROM card_attempts a JOIN project_steps ps ON ps.job=a.job_id WHERE a.card_id=?
       UNION ALL SELECT 1 FROM card_edges ce JOIN project_steps ps ON ps.edge=ce.edge_id WHERE ce.target_id=?
       LIMIT 1`,
      cardId,
      cardId,
      cardId,
    ),
  );
}

export function isUnusedManualDraft(s: BotStore, cardId: string): boolean {
  return Boolean(
    s.get(
      `SELECT 1
       FROM draft_cards d
       JOIN task_cards c ON c.card_id = d.card_id
       WHERE d.card_id = ?
         AND d.kind = 'manual'
         AND c.next_round = 0
         AND NOT EXISTS (SELECT 1 FROM card_attempts a WHERE a.card_id = d.card_id)
         AND NOT EXISTS (SELECT 1 FROM form_deliveries f WHERE f.target_id = d.card_id AND f.state = 'accepted')`,
      cardId,
    ),
  );
}

function normalizeCardText(rawLabel: string, rawInstruction: string) {
  need(typeof rawLabel === "string" && !/[\x00-\x1f]/u.test(rawLabel), invalid);
  need(typeof rawInstruction === "string" && !rawInstruction.includes("\0"), invalid);
  const label = rawLabel.trim().length === 0 ? "" : text(rawLabel, 120);
  const instruction = rawInstruction.trim().length === 0 ? "" : text(rawInstruction, 4096, true);
  return { label, instruction };
}

export function createCard(e: BotEngine, p: CreateCardInput): string {
  const { s } = e;
  need(
    protocolUUID(p.key) &&
      protocolUUID(p.botId) &&
      Number.isSafeInteger(p.generation) &&
      p.generation >= 1 &&
      (p.kind === "manual" || p.kind === "receiver"),
    invalid,
  );
  const { label, instruction } = normalizeCardText(p.label, p.instruction);
  const fingerprint = hash(JSON.stringify([p.botId, p.generation, p.kind, label, instruction]));

  return s.tx(() => {
    const old = s.get<{ card_id: string; fingerprint: string }>(
      "SELECT card_id, fingerprint FROM card_creations WHERE request_key = ?",
      p.key,
    );
    if (old) {
      need(old.fingerprint === fingerprint, invalid);
      return old.card_id;
    }

    const b = editableBot(s, p.botId);
    need(b.status === "active" && b.auth_generation === p.generation, stale);
    if (p.kind === "manual") need(b.role !== "worker", invalid);

    const cardId = createReceiver(s, p.botId, label, instruction);
    const now = e.clock();
    s.run(
      "INSERT INTO draft_cards(card_id, bot_id, kind, card_version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)",
      cardId,
      p.botId,
      p.kind,
      now,
      now,
    );
    s.run(
      "INSERT INTO card_creations(request_key, card_id, fingerprint) VALUES (?, ?, ?)",
      p.key,
      cardId,
      fingerprint,
    );
    s.event("card", cardId, "created", now);
    return cardId;
  });
}

export function updateCard(
  e: BotEngine,
  p: UpdateCardInput,
  actor: "desktop" | "agent" = "desktop",
): string {
  const { s } = e;
  need(
    protocolUUID(p.botId) &&
      protocolUUID(p.cardId) &&
      Number.isSafeInteger(p.generation) &&
      p.generation >= 1 &&
      Number.isSafeInteger(p.cardVersion) &&
      p.cardVersion >= 1,
    invalid,
  );
  const { label, instruction } = normalizeCardText(p.label, p.instruction);

  return s.tx(() => {
    const b = editableBot(s, p.botId);
    need(b.status === "active" && b.auth_generation === p.generation, stale);

    const row = s.get<{
      card_id: string;
      bot_id: string;
      kind: CardKind;
      card_version: number;
      label: string;
      instruction: string;
    }>(
      `SELECT d.card_id, d.bot_id, d.kind, d.card_version, c.label, c.instruction
       FROM draft_cards d
       JOIN task_cards c ON c.card_id = d.card_id
       WHERE d.card_id = ?`,
      p.cardId,
    );
    need(row && row.bot_id === p.botId, invalid);
    need(!isProjectCard(s, p.cardId), invalid);
    need(row.card_version === p.cardVersion, stale);
    if (actor === "agent") {
      need(!s.get("SELECT 1 FROM card_attempts WHERE card_id=? LIMIT 1", p.cardId), stale);
      if (row.instruction !== instruction) {
        need(
          !s.get(
            `SELECT 1 FROM card_edges WHERE enabled=1 AND (source_id=? OR target_id=?)
          UNION ALL SELECT 1 FROM form_deliveries WHERE target_id=? AND state IN ('pending','accepted')
          LIMIT 1`,
            p.cardId,
            p.cardId,
            p.cardId,
          ),
          stale,
        );
      }
    }

    if (row.label === label && row.instruction === instruction) {
      return p.cardId;
    }

    const now = e.clock();
    const updated = s.run(
      `UPDATE draft_cards
       SET card_version = card_version + 1, updated_at = ?
       WHERE card_id = ? AND bot_id = ? AND card_version = ?`,
      now,
      p.cardId,
      p.botId,
      p.cardVersion,
    );
    need(updated === 1, stale);
    s.run(
      "UPDATE task_cards SET label = ?, instruction = ? WHERE card_id = ? AND bot_id = ?",
      label,
      instruction,
      p.cardId,
      p.botId,
    );
    s.event("card", p.cardId, "updated", now);
    return p.cardId;
  });
}
