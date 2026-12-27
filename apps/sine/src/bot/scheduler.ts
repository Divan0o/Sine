import { editableBot } from "./domain.ts";
import { NodeCrypto } from "./platform.ts";
import { botFor, type Bot } from "./domain.ts";
import { directory, protocolUUID, invalid, need, stale, text } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import { schedule, slots, nextSlot } from "./slots.ts";
import { skillPrompt } from "./skills.ts";
import { StableFiles } from "./watcher.ts";

type Policy = "skip" | "coalesce" | "run_once";
type Arm = {
  botId: string;
  generation: number;
  enabled: boolean;
  queued_job_policy: "drain" | "cancel_queued";
};
type Plan = {
  botId: string;
  generation: number;
  id?: string | undefined;
  supersedes?: number | undefined;
  name: string;
  enabled: boolean;
  trigger_type: "cron" | "fsevents";
  expression: string;
  timezone: string;
  missed_run_policy: Policy;
  prompt: string;
  skillId?: string | undefined;
};
type Outcome = "skipped" | "busy" | "deferred" | "rejected" | "fired";
type Rule = Plan & {
  id: string;
  skillId: string;
  next: number | null;
  paused_reason: string | null;
  last_outcome: Outcome | null;
};
const select = `SELECT routine_id id,bot_id botId,name,enabled,auth_generation generation,trigger_type,paused_reason,
 json_extract(trigger_config_json,'$.last_outcome') last_outcome,
 json_extract(trigger_config_json,'$.expression') expression,json_extract(trigger_config_json,'$.timezone') timezone,
 missed_run_policy,prompt_template prompt,coalesce(skill_id,'') skillId,next_fire_at AS "next" FROM bot_routines`;
function next(p: Plan, now: number) {
  if (p.trigger_type === "fsevents") return null;
  return nextSlot(schedule(p.expression, p.timezone), now);
}
export class Routines {
  private engine: BotEngine;
  private watchers = new Map<string, StableFiles>();
  constructor(engine: BotEngine) {
    this.engine = engine;
  }
  list() {
    return this.engine.s
      .all<Omit<Rule, "enabled"> & { enabled: number }>(select + " ORDER BY created_at")
      .map((r) => ({ ...r, enabled: !!r.enabled }));
  }
  private rule(id: string) {
    const r = this.list().find((r) => r.id === id);
    need(r, invalid);
    return r;
  }
  resetSlots(botId: string, now: number) {
    for (const r of this.list())
      if (r.botId === botId && r.enabled)
        this.engine.s.run(
          "UPDATE bot_routines SET next_fire_at=? WHERE routine_id=?",
          next(r, now),
          r.id,
        );
  }
  arm(input: Arm) {
    const { s, clock } = this.engine;
    const { botId, enabled, queued_job_policy } = input;
    need(["cancel_queued", "drain"].includes(queued_job_policy), invalid);
    s.tx(() => {
      const b = editableBot(s, botId);
      need(b.status === "active" && input.generation === b.auth_generation, stale);
      const now = clock();
      const meta = { operator: "desktop", scope: botId, effective_at: now, queued_job_policy };
      s.run(
        "UPDATE bots SET auto_trigger_enabled=?,auto_trigger_meta=?,updated_at=? WHERE bot_id=?",
        Number(enabled),
        JSON.stringify(meta),
        now,
        botId,
      );
      if (!enabled) this.clearWaiting(botId);
      if (!enabled && queued_job_policy === "cancel_queued") {
        for (const j of s.all<{ job_id: string }>(
          `SELECT j.job_id FROM job_runs j
           WHERE j.bot_id=?
             AND (
               j.routine_id IS NOT NULL
               OR EXISTS(
                 SELECT 1 FROM form_deliveries d
                 WHERE d.id=json_extract(j.scope_json,'$.delivery') AND d.automatic=1
               )
             )
             AND (
               j.status='queued'
               OR (
                 j.status='running'
                 AND EXISTS(
                   SELECT 1 FROM action_executions a
                   WHERE a.job_id=j.job_id AND a.status='pending_exec' AND a.attempt_count=0
                 )
                 AND NOT EXISTS(
                   SELECT 1 FROM action_executions a
                   WHERE a.job_id=j.job_id
                     AND (
                       a.status IN ('executing','outcome_unknown','confirmed_success','confirmed_failed')
                       OR a.attempt_count>0
                     )
                 )
                 AND NOT EXISTS(SELECT 1 FROM card_leases cl WHERE cl.job_id=j.job_id)
               )
             )`,
          botId,
        ))
          this.engine.stop(j.job_id, now);
      }
      if (enabled && !b.auto_trigger_enabled) this.resetSlots(botId, now);
      s.event("bot", botId, enabled ? "armed" : "disarmed", now);
    });
    this.sync();
  }
  upsert(p: Plan) {
    const { s, clock } = this.engine;
    const id = p.id ?? NodeCrypto.randomUUID();
    s.tx(() => {
      const b = editableBot(s, p.botId);
      need(b.role !== "worker", invalid);
      need(b.status === "active" && b.auth_generation === p.generation, stale);
      if (p.id !== undefined) {
        const previous = this.rule(id);
        need(previous.botId === b.bot_id, invalid);
        need(
          previous.generation === p.generation
            ? p.supersedes === undefined
            : previous.generation === p.supersedes && previous.paused_reason === "revoked",
          stale,
        );
      } else need(p.supersedes === undefined, invalid);
      const files = p.trigger_type === "fsevents";
      need(files || p.trigger_type === "cron", invalid);
      if (files) {
        need(b.autonomy_tier !== "L0_READONLY", invalid);
      }
      const now = clock(),
        due = next(p, now);
      const config = JSON.stringify(
        files
          ? { expression: "", timezone: "", directory: "inbox" }
          : { expression: p.expression, timezone: p.timezone },
      );
      const prompt = p.skillId && !p.prompt ? "" : text(p.prompt, 3600, true);
      // Reserve the newline and at least one UTF-16 code unit for a file.
      this.compose({ ...p, prompt }, b, files ? "文" : undefined);
      if (files) directory(s.vault(b), "inbox");
      s.run(
        `INSERT INTO bot_routines(routine_id,bot_id,skill_id,name,enabled,trigger_type,trigger_config_json,missed_run_policy,prompt_template,next_fire_at,auth_generation,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(routine_id) DO UPDATE SET
        skill_id=excluded.skill_id,name=excluded.name,enabled=excluded.enabled,trigger_type=excluded.trigger_type,
        trigger_config_json=excluded.trigger_config_json,missed_run_policy=excluded.missed_run_policy,prompt_template=excluded.prompt_template,
        next_fire_at=excluded.next_fire_at,auth_generation=excluded.auth_generation,updated_at=excluded.updated_at,paused_reason=NULL`,
        id,
        p.botId,
        p.skillId || null,
        text(p.name, 64),
        Number(p.enabled),
        p.trigger_type,
        config,
        p.missed_run_policy,
        prompt,
        due,
        b.auth_generation,
        now,
        now,
      );
      s.event("routine", id, "updated", now);
    });
    this.drop(id);
    this.sync();
    return id;
  }
  setEnabled(id: string, enabled: boolean) {
    const r = this.rule(id);
    if (enabled) return this.upsert({ ...r, enabled });
    const { s, clock } = this.engine;
    s.tx(() => {
      s.run("UPDATE bot_routines SET enabled=0,updated_at=? WHERE routine_id=?", clock(), id);
      s.event("routine", id, "disabled", clock());
    });
    this.drop(id);
    return id;
  }
  private allowed(b: Bot, r: Rule) {
    return (
      b.status === "active" &&
      b.auto_trigger_enabled === 1 &&
      r.enabled &&
      b.auth_generation === r.generation
    );
  }
  private compose(p: Plan, b: Bot, body?: string) {
    const skill = p.skillId
      ? skillPrompt(this.engine.s, b, p.skillId, p.trigger_type === "fsevents")
      : "";
    return text([p.prompt, skill, body].filter(Boolean).join("\n"), 4096, true);
  }
  // Validate the combined length and tool boundary without rescheduling.
  checkPrompt(id: string, bot: Bot, prompt: string) {
    const r = this.rule(id);
    need(r.botId === bot.bot_id && r.generation === bot.auth_generation, stale);
    this.compose(
      { ...r, prompt: text(prompt, 3600, true) },
      bot,
      r.trigger_type === "fsevents" ? "文" : undefined,
    );
  }
  clearWaiting(botId: string) {
    this.engine.s.run(
      "UPDATE bot_routines SET trigger_config_json=json_remove(trigger_config_json,'$.waiting','$.last_outcome') WHERE bot_id=?",
      botId,
    );
  }
  private waiting(id: string): Set<string> {
    const row = this.engine.s.get<{ names: string }>(
      "SELECT coalesce(json_extract(trigger_config_json,'$.waiting'),'[]') names FROM bot_routines WHERE routine_id=?",
      id,
    );
    return new Set(JSON.parse(row?.names ?? "[]"));
  }
  private report(id: string, outcome: Outcome, key?: string) {
    const { s, clock } = this.engine;
    // Persist only a digest of a deferred leaf. File contents are re-read
    // through the same two stable samples and confinement policy on restart.
    const names = this.waiting(id);
    if (key) {
      if (outcome === "deferred") names.add(key);
      else names.delete(key);
    }
    const list = JSON.stringify([...names]);
    if (
      s.run(
        `UPDATE bot_routines SET trigger_config_json=json_set(trigger_config_json,'$.last_outcome',?,'$.waiting',json(?))
        WHERE routine_id=? AND (json_extract(trigger_config_json,'$.last_outcome') IS NOT ? OR coalesce(json_extract(trigger_config_json,'$.waiting'),'[]')!=?)`,
        outcome,
        list,
        id,
        outcome,
        list,
      )
    )
      s.event("routine", id, outcome, clock());
  }
  private enqueue(r: Rule, slot: string, body?: string) {
    const { s, clock } = this.engine;
    const b = botFor(s, r.botId);
    need(this.allowed(b, r), invalid);
    const key = r.id + ":" + slot;
    const prior = s.get<{ job_id: string }>(
      "SELECT job_id FROM job_runs WHERE idempotency_key=?",
      key,
    );
    if (prior) return prior.job_id;
    const prompt = this.compose(r, b, body);
    if (
      s.get(
        "SELECT 1 FROM job_runs WHERE routine_id=? AND status IN ('queued','running','needs_approval','needs_verification','blocked')",
        r.id,
      )
    )
      return;
    const id = this.engine.enqueue(
      { botId: r.botId, prompt, key },
      r.id,
      slot.startsWith("manual:") ? "desktop_chat" : body ? "routine_fsevents" : "routine_cron",
    );
    s.run("UPDATE bot_routines SET last_fired_at=? WHERE routine_id=?", clock(), r.id);
    if (body === undefined) this.report(r.id, "fired");
    return id;
  }
  triggerNow(id: string, key: string) {
    need(protocolUUID(key), invalid);
    const job = this.engine.s.tx(() => this.enqueue(this.rule(id), "manual:" + key));
    need(job, invalid);
    this.engine.begin(job);
    return job;
  }
  private drop(id: string) {
    this.watchers.get(id)?.close();
    this.watchers.delete(id);
  }
  close() {
    for (const id of this.watchers.keys()) this.drop(id);
  }
  sync() {
    const { s, clock } = this.engine;
    for (const r of this.list()) {
      const b = botFor(s, r.botId);
      if (
        !this.allowed(b, r) ||
        r.trigger_type !== "fsevents" ||
        b.autonomy_tier === "L0_READONLY"
      ) {
        this.drop(r.id);
        continue;
      }
      if (this.watchers.has(r.id)) continue;
      try {
        const w = new StableFiles(directory(s.vault(b), "inbox"), clock);
        w.start(() => {
          try {
            this.pause(r.id);
          } catch {
            this.drop(r.id);
          }
        });
        this.watchers.set(r.id, w);
        const pending = this.waiting(r.id);
        w.restore(pending);
        for (const key of pending) s.tx(() => this.report(r.id, "rejected", key));
      } catch {
        this.pause(r.id);
      }
    }
  }
  private pause(id: string) {
    const { s, clock } = this.engine;
    this.drop(id);
    s.tx(() => {
      s.run("UPDATE bot_routines SET enabled=0,paused_reason='invalid' WHERE routine_id=?", id);
      s.event("routine", id, "paused", clock());
    });
  }
  collect() {
    const { s, clock } = this.engine;
    this.sync();
    for (const [id, w] of this.watchers)
      w.poll(
        (digest, body, key) =>
          s.tx(() => {
            const job = this.enqueue(this.rule(id), "file:" + digest, body);
            this.report(id, job ? "fired" : "deferred", key);
            return !!job;
          }),
        (key) => s.tx(() => this.report(id, "rejected", key)),
      );
    const now = clock();
    for (const item of this.list()) {
      if (!item.enabled || item.next === null || item.next > now) continue;
      try {
        s.tx(() => {
          const r = this.rule(item.id);
          if (!this.allowed(botFor(s, r.botId), r) || r.next === null) return;
          const slot = slots(schedule(r.expression, r.timezone), r.next, now, r.missed_run_policy);
          s.run("UPDATE bot_routines SET next_fire_at=? WHERE routine_id=?", slot.next, r.id);
          s.event("routine", r.id, "advanced", now);
          if (slot.fire === null) this.report(r.id, "skipped");
          else if (!this.enqueue(r, "cron:" + slot.fire)) this.report(r.id, "busy");
        });
      } catch {
        this.pause(item.id);
      }
    }
    return s.all<{ job_id: string }>(
      "SELECT job_id FROM job_runs WHERE routine_id IS NOT NULL AND status='queued' ORDER BY rowid",
    );
  }
}
