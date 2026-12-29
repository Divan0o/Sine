import { previewTriggerChange } from "./forms.ts";
import { cancellation } from "./cancelPreview.ts";
import { validateTool } from "../../../../divano/macos/native/agentTools.mjs";
import { AgentSocket, type AgentPeer } from "./agentSocket.ts";
import { execute } from "./agentActions.ts";
import { Grant } from "./agentGrant.ts";
import { exact, invalid, need, stale, unavailable } from "./guards.ts";
import { nativeHelper } from "./nativeHelper.ts";
import type { BotEngine } from "./orchestrator.ts";
import { NodeCrypto, NodePath } from "./platform.ts";
import {
  planCleanup,
  confirmCleanup,
  planDestruction,
  confirmDestruction,
  restoreFromPlan,
} from "./retiredCleanup.ts";

const fresh = new Map([
  ["sine.start_task", "run"],
  ["sine.preview_project", "project"],
  ["sine.get_result", "result"],
]);
type Refresh = (signal: AbortSignal) => Promise<void>;

// Neither the relay nor an MCP tool can invoke manage(). Only the desktop
// transport can bind a connected helper to a new, in-memory grant.
export class AgentControl {
  private readonly sessions = new Map<string, Grant>();
  private readonly helper = nativeHelper("SineAgent", unavailable);
  private socket?: AgentSocket | undefined;
  private readonly e: BotEngine;
  private readonly refresh: Refresh;
  private starting?: { abort: AbortController; socket?: AgentSocket } | undefined;
  // One desktop preview at a time. No selection, file pin, action or challenge
  // is inherited by a new preview or a restarted service.
  private cleanup?:
    | { botId: string; action: string; digest: string; challenge: string; expires: number }
    | undefined;
  constructor(e: BotEngine, refresh: Refresh) {
    this.e = e;
    this.refresh = refresh;
  }
  close() {
    const starting = this.starting;
    this.starting = undefined;
    starting?.abort.abort();
    starting?.socket?.close();
    const socket = this.socket;
    this.socket = undefined;
    for (const g of this.sessions.values()) g.close();
    socket?.close();
  }
  private async enable(signal: AbortSignal) {
    need(!this.starting && !this.socket, invalid);
    const attempt: NonNullable<AgentControl["starting"]> = { abort: new AbortController() };
    this.starting = attempt;
    const current = AbortSignal.any([signal, attempt.abort.signal]);
    try {
      await this.helper.prepare(current);
      need(!current.aborted && this.starting === attempt, stale);
      const socket = new AgentSocket(this.e.s.root, this.helper.ready(), (disconnect) => {
        need(this.socket === socket, unavailable);
        return this.connect(disconnect, () => this.helper.ready());
      });
      attempt.socket = socket;
      await socket.start();
      need(!current.aborted && this.starting === attempt, stale);
      this.socket = socket;
    } catch (error) {
      attempt.socket?.close();
      throw error;
    } finally {
      if (this.starting === attempt) this.starting = undefined;
    }
  }
  connect(disconnect: () => void, identity: () => void): AgentPeer {
    identity();
    need(this.sessions.size < 8, unavailable);
    const g = new Grant(this.e, () => {
      this.sessions.delete(g.id);
      disconnect();
    });
    this.sessions.set(g.id, g);
    let active = 0;
    return {
      close: () => g.close(),
      request: async (tool, args) => {
        identity();
        g.alive();
        need(validateTool(tool, args), invalid);
        // Limit command/event floods per connection, including unauthorised polling.
        g.admit();
        if (tool === "sine.status") {
          if (g.active) g.check();
          return {
            id: g.id,
            code: g.code,
            status: g.active ? "authorized" : "waiting_for_user",
            expiresAt: g.expires,
            scopes: [...g.permissions],
            remaining: g.budget,
          };
        }
        const wait = tool === "sine.wait_for_changes";
        need(wait || active < 4, unavailable);
        if (!wait) active++;
        try {
          g.check();
          const permission = fresh.get(tool);
          if (permission) {
            g.check(permission);
            need(!g.refreshing, unavailable);
            g.refreshing = true;
            try {
              await this.refresh(g.abort.signal);
            } finally {
              g.refreshing = false;
            }
          }
          identity();
          g.check();
          const data = await execute(g, tool.slice(5), args);
          identity();
          g.check();
          const bytes = Buffer.byteLength(JSON.stringify(data));
          need(bytes <= 60000, unavailable);
          // Receipt lookup stays available after the result budget is exhausted.
          if (tool !== "sine.get_command_status") g.charge(bytes);
          return data;
        } finally {
          if (!wait) active--;
        }
      },
    };
  }
  private status() {
    const sessions = [],
      requests = [];
    for (const g of this.sessions.values()) {
      try {
        if (g.active) g.check();
        else g.alive();
      } catch {
        g.close();
        continue;
      }
      sessions.push({
        id: g.id,
        code: g.code,
        active: g.active,
        expiresAt: g.expires,
        scopes: [...g.permissions].join(" · "),
        botIds: [...g.pins.keys()].join(", "),
        repo: g.repo ? NodePath.basename(g.repo) : "",
        remaining: g.budget,
      });
      for (const r of g.requests.values())
        if (g.pending(r))
          requests.push({
            id: r.id,
            title: r.title,
            detail: "连接 " + g.code + " · 两分钟内有效\n" + r.detail,
          });
    }
    return { enabled: !!this.socket, sessions, requests };
  }
  async manage(op: string, data: string, signal: AbortSignal) {
    need(!signal.aborted && typeof data === "string" && Buffer.byteLength(data) <= 16384, invalid);
    const input = JSON.parse(data);
    switch (op) {
      case "status":
        exact(input);
        break;
      case "enable": {
        const { enabled } = exact(input, "enabled");
        need(typeof enabled === "boolean", invalid);
        if (enabled) await this.enable(signal);
        else this.close();
        break;
      }
      case "allow":
      case "revoke": {
        need(typeof input?.id === "string", invalid);
        const g = this.sessions.get(input.id);
        need(g, stale);
        if (op === "allow") g.allow(input);
        else {
          exact(input, "id");
          g.close();
        }
        break;
      }
      case "resolve": {
        const { id, approve } = exact(input, "id", "approve");
        need(typeof id === "string" && typeof approve === "boolean", invalid);
        const g = [...this.sessions.values()].find((x) => x.requests.has(id));
        need(g, stale);
        const request = g.requests.get(id);
        need(request && g.pending(request), stale);
        if (approve && request.kind !== "connect" && request.kind !== "disconnect") {
          await this.refresh(AbortSignal.any([signal, g.abort.signal]));
          need(!signal.aborted, stale);
        }
        await g.decide(id, approve);
        break;
      }
      case "previewTriggerChange": {
        const { sourceId, targetId, edgeId, revision, mode, autoSubmit } = exact(
          input,
          "sourceId",
          "targetId",
          "edgeId",
          "revision",
          "mode",
          "autoSubmit",
        );
        need(
          typeof sourceId === "string" &&
            typeof targetId === "string" &&
            typeof edgeId === "string" &&
            typeof revision === "number" &&
            Number.isSafeInteger(revision) &&
            (mode === "manual" || mode === "auto" || mode === "remove") &&
            typeof autoSubmit === "boolean",
          invalid,
        );
        const { digest, jobs, pending, actions, tickets, outputs, unknown } = this.e.s.tx(() =>
          previewTriggerChange(this.e.s, {
            sourceId,
            targetId,
            edgeId,
            revision,
            mode,
            autoSubmit,
          }),
        );
        return { digest, jobs, pending, actions, tickets, outputs, unknown };
      }
      case "previewCancel": {
        const { jobId } = exact(input, "jobId");
        need(typeof jobId === "string", invalid);
        return cancellation(this.e.s, jobId);
      }
      case "previewRemoval": {
        const { botId } = exact(input, "botId");
        need(typeof botId === "string", invalid);
        return this.e.previewRemoval(botId);
      }
      case "planCleanup": {
        const { botId, action } = exact(input, "botId", "action");
        need(
          typeof botId === "string" &&
            typeof action === "string" &&
            ["quarantine", "restore", "destroy"].includes(action),
          invalid,
        );
        this.cleanup = undefined;
        const plan =
          action === "quarantine" ? planCleanup(this.e, botId) : planDestruction(this.e, botId);
        const challenge = NodeCrypto.randomUUID();
        this.cleanup = {
          botId,
          action,
          digest: plan.digest,
          challenge,
          expires: this.e.clock() + 120000,
        };
        return {
          ...plan,
          challenge,
          action,
          items: plan.items.map((item) => ({
            ...item,
            label:
              action === "restore"
                ? item.label.replace(/^最终销毁隔离副本 /u, "恢复文件 ").split(" · 不可逆")[0]
                : item.label,
          })),
        };
      }
      case "remove": {
        const { botId, generation, digest } = exact(input, "botId", "generation", "digest");
        need(
          typeof botId === "string" && typeof generation === "number" && typeof digest === "string",
          invalid,
        );
        this.e.removeBot(botId, generation, digest);
        this.status();
        return {};
      }
      case "confirmCleanup": {
        const { botId, digest, selected, action, challenge } = exact(
          input,
          "botId",
          "digest",
          "selected",
          "action",
          "challenge",
        );
        const preview = this.cleanup;
        need(
          preview &&
            preview.botId === botId &&
            preview.digest === digest &&
            preview.action === action &&
            preview.challenge === challenge &&
            this.e.clock() < preview.expires,
          stale,
        );
        this.cleanup = undefined;
        need(
          typeof botId === "string" &&
            typeof digest === "string" &&
            Array.isArray(selected) &&
            selected.length > 0 &&
            selected.every((x) => typeof x === "string"),
          invalid,
        );
        await this.e.exchangeMemory.prepare(signal);
        need(!signal.aborted && this.e.clock() < preview.expires, stale);
        if (action === "restore") {
          need(selected.length === 1 && selected[0] !== undefined, invalid);
          restoreFromPlan(this.e, botId, digest, selected[0]);
          return { processed: 1, retained: 0, blocked: 0, unresolved: 0 };
        }
        const report = (action === "destroy" ? confirmDestruction : confirmCleanup)(
          this.e,
          botId,
          digest,
          selected,
        );
        return {
          processed: report.processed.length,
          retained: report.retained.length,
          blocked: report.blocked.length,
          unresolved: report.needsReconcile.length,
        };
      }
      default:
        need(false, invalid);
    }
    return this.status();
  }
}
