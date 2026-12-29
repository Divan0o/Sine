import { NodeCrypto, NodeFS } from "./platform.ts";
import type { BotEngine } from "./orchestrator.ts";
import { editableBot, botFor, sameBinding, type Bot } from "./domain.ts";
import {
  localError,
  exact,
  hash,
  invalid,
  need,
  protocolUUID,
  stale,
  unavailable,
} from "./guards.ts";
import { mobileText } from "../remote/projection.ts";

export const uuid = () => NodeCrypto.randomUUID();
export const scopes = [
  "read",
  "result",
  "draft",
  "run",
  "manage",
  "create",
  "connect",
  "project",
  "cancel",
];
export function publicName(text: string) {
  try {
    return mobileText(text, 120);
  } catch {
    return "已隐藏";
  }
}
export function canonical(v: unknown): string {
  return JSON.stringify(v, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  );
}
export type Confirmation = {
  id: string;
  title: string;
  detail: string;
  expires: number;
  state: string;
  perform?: (() => Promise<unknown> | unknown) | undefined;
};
export class Grant {
  readonly id = uuid();
  readonly code = String(NodeCrypto.randomInt(100000, 1000000));
  readonly abort = new AbortController();
  readonly pins = new Map<string, Bot>();
  readonly requests = new Map<string, Confirmation>();
  readonly previews = new Map<string, { signature: string; pin: string; expires: number }>();
  readonly commands = new Map<string, { fingerprint: string; result: unknown }>();
  readonly roots = new Set<string>();
  readonly e: BotEngine;
  private readonly drop: () => void;
  private timer: ReturnType<typeof setTimeout>;
  private water: number;
  private cursor = uuid();
  private repoPin = "";
  private bytes = 0;
  private claims = 0;
  private scopeIds = "[]";
  expires: number;
  permissions = new Set<string>();
  budget = 0;
  repo = "";
  writing = false;
  refreshing = false;
  private windowStart = 0;
  private admitted = 0;
  admit() {
    const now = this.e.clock();
    if (now - this.windowStart >= 1000) {
      this.admitted = 0;
      this.windowStart = now;
    }
    need(++this.admitted <= 32, unavailable);
  }
  waiting = false;
  constructor(e: BotEngine, drop: () => void) {
    this.e = e;
    this.drop = drop;
    this.expires = e.clock() + 120000;
    this.timer = setTimeout(() => this.close(), 120000).unref();
    this.water = e.s.cursor().cursor_seq;
  }
  close() {
    if (this.abort.signal.aborted) return;
    clearTimeout(this.timer);
    this.abort.abort();
    this.requests.clear();
    this.previews.clear();
    this.commands.clear();
    this.pins.clear();
    this.drop();
  }
  get active() {
    return this.permissions.size > 0;
  }
  alive() {
    need(
      !this.e.closing && !this.abort.signal.aborted && this.e.clock() < this.expires,
      unavailable,
    );
  }
  private pin(dir: string) {
    if (!dir) return "";
    const st = NodeFS.lstatSync(dir, { bigint: true });
    need(st.isDirectory() && NodeFS.realpathSync.native(dir) === dir && dir !== "/", invalid);
    return [st.dev, st.ino].join("/");
  }
  allow(input: unknown) {
    this.alive();
    const {
      id,
      code,
      botIds,
      scopes: enabled,
      budget,
      repo,
    } = exact(input, "id", "code", "botIds", "scopes", "budget", "repo");
    need(
      !this.active &&
        id === this.id &&
        code === this.code &&
        Array.isArray(botIds) &&
        botIds.length <= 16 &&
        Array.isArray(enabled) &&
        enabled.includes("read") &&
        enabled.every((s) => scopes.includes(s)) &&
        (botIds.length > 0 || enabled.includes("create")) &&
        typeof budget === "number" &&
        Number.isSafeInteger(budget) &&
        budget > 0 &&
        budget <= 16 &&
        typeof repo === "string" &&
        (!repo || enabled.includes("project")),
      invalid,
    );
    const pins = new Map<string, Bot>();
    for (const id of botIds) {
      need(protocolUUID(id), invalid);
      const b = editableBot(this.e.s, id);
      need(["active", "paused"].includes(b.status), invalid);
      pins.set(id, b);
    }
    this.repoPin = this.pin(repo);
    this.repo = repo;
    for (const [id, b] of pins) this.pins.set(id, b);
    this.scopeIds = JSON.stringify([...pins.keys()]);
    this.permissions = new Set(enabled);
    this.budget = budget;
    this.expires = this.e.clock() + 600000;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), 600000).unref();
    this.water = this.e.s.cursor().cursor_seq;
  }
  check(scope = "read") {
    this.alive();
    need(this.permissions.has(scope), unavailable);
    // This is on every request and every visible event. Recheck all pins
    // in one bounded query without loading policies, paths or histories.
    const rows = this.e.s.all<
      Pick<
        Bot,
        | "bot_id"
        | "auth_generation"
        | "role"
        | "status"
        | "connection_stamp"
        | "account_stamp"
        | "model_id"
        | "provider_id"
      >
    >(
      `SELECT bot_id,auth_generation,role,status,connection_stamp,account_stamp,model_id,provider_id FROM bots
       WHERE bot_id IN (SELECT value FROM json_each(?))
       AND NOT EXISTS(SELECT 1 FROM removed_bots r WHERE r.bot_id=bots.bot_id)`,
      this.scopeIds,
    );
    if (rows.length !== this.pins.size) {
      this.close();
      need(false, stale);
    }
    for (const bot of rows) {
      const pin = this.pins.get(bot.bot_id);
      if (
        !pin ||
        bot.auth_generation !== pin.auth_generation ||
        bot.role !== pin.role ||
        !sameBinding(bot, pin) ||
        bot.status === "archived"
      ) {
        this.close();
        need(false, stale);
      }
    }
    if (scope === "project") need(this.pin(this.repo) === this.repoPin, stale);
  }
  bot(id: string) {
    need(this.pins.has(id), unavailable);
    return botFor(this.e.s, id);
  }
  charge(bytes: number) {
    this.bytes += bytes;
    need(this.bytes <= 2 * 1024 * 1024, unavailable);
  }
  reserve() {
    this.check();
    for (const id of this.roots) {
      const row = this.e.s.get<{ status: string }>(
        "SELECT status FROM job_runs WHERE job_id=?",
        id,
      );
      if (row && ["completed", "cancelled", "failed", "rejected"].includes(row.status))
        this.roots.delete(id);
    }
    need(this.budget > 0 && this.roots.size < Math.min(3, this.pins.size), unavailable);
    this.budget--;
  }
  request(title: string, detail: string, perform: NonNullable<Confirmation["perform"]>) {
    need(this.requests.size < 32 && detail.length <= 2000, unavailable);
    const id = uuid();
    this.requests.set(id, {
      id,
      title,
      detail,
      perform,
      state: "pending",
      expires: Math.min(this.expires, this.e.clock() + 120000),
    });
    return { status: "waiting_for_user", id };
  }
  pending(r: Confirmation) {
    if (r.state === "pending" && r.expires <= this.e.clock()) {
      r.state = "expired";
      r.perform = undefined;
    }
    return r.state === "pending";
  }
  async decide(id: string, approved: boolean) {
    this.check();
    const r = this.requests.get(id);
    need(r && this.pending(r) && r.perform && !this.writing, stale);
    const perform = r.perform;
    r.perform = undefined;
    if (!approved) {
      r.state = "rejected";
      return;
    }
    r.state = "processing";
    this.writing = true;
    try {
      await perform();
      r.state = "completed";
    } catch (error) {
      r.state = "expired";
      throw error;
    } finally {
      this.writing = false;
    }
  }
  async mutate(op: string, key: string, args: unknown, run: () => Promise<unknown>) {
    this.check();
    const fingerprint = hash(canonical([op, args])),
      request = hash(key);
    const old = this.commands.get(request);
    if (old) {
      need(old.fingerprint === fingerprint, invalid);
      return old.result;
    }
    need(!this.writing && this.claims < 128, unavailable);
    // A client key cannot alias a native command. A lost reply is never permission to resend.
    const { s } = this.e;
    need(
      s.run(
        "INSERT OR IGNORE INTO agent_commands VALUES(?,?,?,?,'claimed',?)",
        request,
        hash(this.id),
        op,
        fingerprint,
        this.e.clock(),
      ) === 1,
      stale,
    );
    this.claims++;
    this.writing = true;
    try {
      const result = await run();
      this.commands.set(request, { fingerprint, result });
      s.run("UPDATE agent_commands SET state='completed' WHERE request_hash=?", request);
      return result;
    } finally {
      this.writing = false;
    }
  }
  private changes() {
    this.check();
    const s = this.e.s;
    const events = s.events({ daemon_epoch: s.epoch, after_seq: this.water });
    this.water = events.cursor_seq;
    // Resolve one event batch in one query, including manual form inbox
    // changes. An edge is visible only if both endpoints are authorized.
    const visible =
      events.events.length &&
      s.get(
        `
     WITH ids(id) AS (SELECT value FROM json_each(?)),
       scope(bot) AS (SELECT value FROM json_each(?)),
       links(edge) AS (
         SELECT id FROM ids UNION ALL
         SELECT edge_id FROM form_deliveries WHERE id IN ids UNION ALL
         SELECT edge_id FROM form_deliveries WHERE submission_id IN ids
       )
     SELECT 1 FROM ids WHERE id IN scope
     UNION ALL SELECT 1 FROM job_runs WHERE job_id IN ids AND bot_id IN scope
     UNION ALL SELECT 1 FROM task_cards WHERE card_id IN ids AND bot_id IN scope
     UNION ALL SELECT 1 FROM card_edges e
       JOIN task_cards a ON e.source_id=a.card_id JOIN task_cards b ON e.target_id=b.card_id
       WHERE e.edge_id IN links AND a.bot_id IN scope AND b.bot_id IN scope LIMIT 1`,
        JSON.stringify(events.events.map((row) => row.entity_id)),
        this.scopeIds,
      );
    if (visible || events.resync_required) this.cursor = uuid();
    return { cursor: this.cursor, resync: events.resync_required };
  }
  async wait(cursor?: string) {
    need(!this.waiting, unavailable);
    if (!cursor || cursor !== this.cursor) return { ...this.changes(), resync: true };
    const now = this.changes();
    if (now.cursor !== cursor) return now;
    this.waiting = true;
    return new Promise((resolve, reject) => {
      const s = this.e.s,
        signal = this.abort.signal;
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        s.listeners.delete(change);
        this.waiting = false;
      };
      const cancel = () => {
        finish();
        reject(localError(unavailable));
      };
      const change = () => {
        try {
          const next = this.changes();
          if (next.cursor !== cursor) {
            finish();
            resolve(next);
          }
        } catch {
          cancel();
        }
      };
      const timer = setTimeout(() => {
        finish();
        resolve({ cursor, resync: false });
      }, 25000);
      signal.addEventListener("abort", cancel, { once: true });
      s.listeners.add(change);
    });
  }
}
