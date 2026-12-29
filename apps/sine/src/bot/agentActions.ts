import { cancellation } from "./cancelPreview.ts";
import { jobFor, independentResult } from "./domain.ts";
import { createCard, updateCard, type CreateCardInput } from "./draftCards.ts";
import { createBot, renameBot, sendTurn } from "./workbench.ts";
import {
  configureTrigger,
  submitLive,
  preflightTrigger,
  previewTriggerChange,
  type Setup,
} from "./forms.ts";
import { canonical, hash, invalid, need, stale, unavailable } from "./guards.ts";
import { mobileText } from "../remote/projection.ts";
import { Grant, publicName, uuid } from "./agentGrant.ts";

type Card = {
  id: string;
  botId: string;
  label: string;
  instruction: string;
  kind: string | null;
  version: number | null;
  rounds: number;
};
type Edge = {
  id: string;
  sourceId: string;
  targetId: string;
  revision: number;
  mode: "auto" | "manual";
  autoSubmit: number;
};
const cardFields = `SELECT c.card_id id,c.bot_id botId,c.label,d.kind,d.card_version version,c.next_round rounds`;
const cardTables = " FROM task_cards c LEFT JOIN draft_cards d ON d.card_id=c.card_id";
const edges = `SELECT edge_id id,source_id sourceId,target_id targetId,revision,mode,auto_submit autoSubmit FROM card_edges`;
function card(g: Grant, id: string) {
  const row = g.e.s.get<Card>(
    cardFields + ",c.instruction" + cardTables + " WHERE c.card_id=?",
    id,
  );
  need(row, unavailable);
  g.bot(row.botId);
  return row;
}
// One confirmation covers one hop. Do not disclose successors to callers.
function requireSingleHop(g: Grant, cardId: string) {
  need(
    !g.e.s.get(
      "SELECT 1 FROM card_edges WHERE enabled=1 AND source_id=? AND auto_submit=1",
      cardId,
    ),
    unavailable,
  );
}
function edge(g: Grant, id: string, revision: number) {
  const row = g.e.s.get<Edge>(edges + " WHERE enabled=1 AND edge_id=?", id);
  need(row && row.revision === revision, stale);
  card(g, row.sourceId);
  card(g, row.targetId);
  return row;
}
function job(g: Grant, id: string) {
  const j = jobFor(g.e.s, id);
  g.bot(j.bot_id);
  return j;
}
function result(g: Grant, id: string) {
  g.check("result");
  const j = job(g, id);
  need(independentResult(g.e.s, j, g.e.provider), unavailable);
  return mobileText(j.summary_md, 65536, true);
}
function project(g: Grant, root: string) {
  g.check("project");
  const row = g.e.s.get<{
    config: string;
    state: string;
    revision: number;
    paused: number;
    round: number;
  }>("SELECT config,state,revision,paused,round FROM project_runs WHERE root=?", root);
  need(row, unavailable);
  const config = JSON.parse(row.config);
  need(config.repo === g.repo, unavailable);
  for (const id of Object.keys(config.pins)) g.bot(id);
  const { state, revision, paused, round } = row;
  return { root, state, revision, paused, round };
}

type Params = CreateCardInput & {
  jobId: string;
  cardId: string;
  cardVersion: number;
  offset?: number;
  edgeAfter?: string;
  connectionId: string;
  page: number;
  id: string;
  cursor?: string;
  edgeId: string;
  revision: number;
  sourceId: string;
  targetId: string;
  mode: "manual" | "auto";
  autoSubmit: boolean;
  root: string;
  preview: string;
  workers: { botId: string; files: string[] }[];
  reviewerId: string;
  choice: string;
  check: string;
  goal: string;
  title: string;
  checks: string;
  constraints: string;
  includeResult: boolean;
  includeIndependent: boolean;
  name: string;
  reason: string;
  status?: string;
  waveform: string;
  color: string;
  provider: string;
  model: string;
  role: "standard" | "worker";
};
export async function execute(g: Grant, name: string, input: unknown) {
  // The closed schema in agentTools is checked before this adapter can be reached.
  const a = input as Params;
  const { e } = g,
    { s } = e;
  g.check();
  switch (name) {
    case "list_bots":
      return {
        bots: Array.from(g.pins.keys(), (id) => {
          const b = g.bot(id);
          return { id, name: publicName(b.display_name), status: b.status, role: b.role };
        }),
      };
    case "get_workspace": {
      const selectedBot = g.bot(a.botId);
      const rows = s.all<
        Omit<Card, "instruction"> & {
          jobId: string | null;
          status: string | null;
          automatic: number;
        }
      >(
        cardFields +
          ",j.job_id jobId,j.status, EXISTS(SELECT 1 FROM card_edges x WHERE x.source_id=c.card_id AND x.enabled=1 AND x.auto_submit=1) automatic" +
          cardTables +
          `
    LEFT JOIN job_runs j ON j.job_id=(SELECT job_id FROM card_attempts x WHERE x.card_id=c.card_id
      ORDER BY round_no DESC,attempt_no DESC LIMIT 1)
    WHERE c.bot_id=? ORDER BY c.position,c.card_id LIMIT 51 OFFSET ?`,
        a.botId,
        a.offset ?? 0,
      );
      const page = rows.slice(0, 50);
      const routes = page.length
        ? s.all<Edge>(
            edges +
              ` WHERE enabled=1 AND source_id IN (SELECT value FROM json_each(?))
     AND target_id IN (SELECT card_id FROM task_cards WHERE bot_id IN (SELECT value FROM json_each(?)))
     AND edge_id>? ORDER BY edge_id LIMIT 101`,
            JSON.stringify(page.map((r) => r.id)),
            JSON.stringify([...g.pins.keys()]),
            a.edgeAfter ?? "",
          )
        : [];
      return {
        cards: page.map(({ label, automatic, ...rest }) => ({
          ...rest,
          label: publicName(label),
          start: !g.permissions.has("run")
            ? "not_granted"
            : selectedBot.status !== "active"
              ? "inactive"
              : rest.kind !== "manual" || selectedBot.role !== "standard"
                ? "not_manual"
                : rest.rounds || rest.jobId
                  ? "already_started"
                  : !g.budget
                    ? "budget_exhausted"
                    : automatic
                      ? "automatic_route"
                      : "requestable",
        })),
        more: rows.length > 50,
        edges: routes.slice(0, 100),
        moreEdges: routes.length > 100,
        ...(routes.length > 100 ? { edgeAfter: routes[99]!.id } : {}),
        scopes: [...g.permissions],
        remaining: g.budget,
      };
    }
    case "get_task": {
      const j = job(g, a.jobId);
      return { jobId: j.job_id, botId: j.bot_id, status: j.status };
    }
    case "get_result": {
      const text = result(g, a.jobId);
      const chars = Array.from(text),
        start = (a.page - 1) * 1024;
      return {
        untrustedText: chars.slice(start, start + 1024).join(""),
        more: start + 1024 < chars.length,
      };
    }
    case "wait_for_changes":
      return g.wait(a.cursor);
    case "get_command_status":
      return g.receipt(a.connectionId, a.key);
    case "get_request_status": {
      const r = g.requests.get(a.id);
      need(r, unavailable);
      g.pending(r);
      if (r.root && r.state === "completed")
        return { status: r.state, root: project(g, r.root).root };
      return { status: r.state };
    }
    case "get_project":
      return project(g, a.root);
    case "preview_project": {
      g.check("project");
      for (const [id, prior] of g.previews) if (prior.expires <= e.clock()) g.previews.delete(id);
      need(g.previews.size < 8 && !g.writing, unavailable);
      const team = { ...a, repo: g.repo, auto: false };
      for (const id of [a.botId, a.reviewerId, ...a.workers.map((w) => w.botId)]) g.bot(id);
      // Do not forward the outer idempotency key to any native command.
      const preview = uuid();

      g.writing = true;
      try {
        const p = await e.coordinator.request(
          { ...team, key: preview, previewOnly: true },
          g.abort.signal,
        );
        g.check("project");
        need(typeof p !== "string", stale);
        g.previews.set(preview, {
          signature: hash(canonical({ ...team, key: undefined })),
          pin: p.pin,
          expires: e.clock() + 120000,
        });
        return { preview, bytes: p.bytes, limit: p.limit, sends: p.sends };
      } finally {
        g.writing = false;
      }
    }
  }
  const scope = (
    {
      create_bot: "create",
      update_bot: "manage",
      request_delete_bot: "manage",
      request_access: "manage",
      create_task: "draft",
      update_task: "draft",
      start_task: "run",
      cancel_task: "cancel",
      connect_tasks: "connect",
      request_disconnect: "connect",
      submit_form: "connect",
      request_project: "project",
      set_project_state: "project",
      request_revision: "project",
    } as Record<string, string>
  )[name];
  need(scope, invalid);
  g.check(scope);
  return g.mutate(name, a.key, a, async () => {
    const key = uuid();
    const who = (id: string) => publicName(g.bot(id).display_name) + " · " + id;
    switch (name) {
      case "create_task":
      case "update_task": {
        const b = g.bot(a.botId);
        need(b.status === "active", stale);
        if (name === "update_task") {
          const current = card(g, a.cardId);
          need(
            current.botId === a.botId &&
              !current.rounds &&
              !s.get("SELECT 1 FROM card_attempts WHERE card_id=?", a.cardId),
            stale,
          );
        }
        const p = { ...a, key, generation: b.auth_generation };
        return { cardId: name === "create_task" ? createCard(e, p) : updateCard(e, p, "agent") };
      }
      case "start_task": {
        const b = g.bot(a.botId),
          row = card(g, a.cardId);
        need(
          row.botId === a.botId &&
            row.kind === "manual" &&
            row.version === a.cardVersion &&
            !row.rounds &&
            b.role === "standard",
          stale,
        );
        requireSingleHop(g, row.id);
        const jobId = await g.withBudget(key, () =>
          sendTurn(
            e,
            {
              key,
              botId: a.botId,
              generation: b.auth_generation,
              previous: "",
              cardId: row.id,
              cardVersion: a.cardVersion,
              prompt: row.instruction || row.label,
            },
            "agent",
          ),
        );
        g.roots.add(jobId);
        return { jobId };
      }
      case "create_bot": {
        const name = mobileText(a.name, 60);
        need(/^[\w.-]+$/u.test(a.model), invalid);
        return g.request(
          "创建只读 Bot",
          canonical({
            name,
            model: a.model,
            provider: a.provider,
            role: a.role,
            waveform: a.waveform,
            color: a.color,
          }),
          () => {
            g.check("create");
            return createBot(e, {
              key,
              name,
              provider: a.provider,
              model: a.model,
              role: a.role,
              waveform: a.waveform,
              color: a.color,
            });
          },
        );
      }
      case "request_access":
        return g.request(
          "查看权限申请（仅知悉，变更需本人进入设置）",
          who(a.botId) + "\n" + mobileText(a.reason, 240),
          () => {},
        );
      case "update_bot": {
        const { botId, key: _, name, status, ...appearance } = a;
        const b = g.bot(botId);
        if (status) {
          need(!name && !Object.keys(appearance).length, invalid);
          return g.request(
            status === "active" ? "恢复 Bot，可能恢复自动工作" : "暂停 Bot",
            who(botId),
            () => {
              g.check("manage");
              need(g.bot(botId).status === b.status, stale);
              return e.setStatus({ botId, generation: b.auth_generation, status });
            },
          );
        }
        need(!!name !== !!Object.keys(appearance).length, invalid);
        if (name) renameBot(e, { botId, name: mobileText(name, 60) });
        else e.updateUiSynth({ botId, ...appearance });
        return { botId };
      }
      case "request_delete_bot": {
        const b = g.bot(a.botId),
          p = e.previewRemoval(a.botId);
        return g.request(
          "从工作台移除，保留历史和文件",
          who(a.botId) +
            "\n任务 " +
            p.jobs +
            "，连线 " +
            p.edges +
            "，例程 " +
            p.routines +
            "，项目 " +
            p.projects +
            "，待处理 " +
            p.pending +
            "，结果未知 " +
            p.unknown,
          () => {
            g.check("manage");
            return e.removeBot(a.botId, b.auth_generation, p.digest);
          },
        );
      }
      case "cancel_task": {
        const j = job(g, a.jobId);
        need(!JSON.parse(j.scope_json).project, invalid);
        const impact = cancellation(e.s, a.jobId);
        return g.request(
          "取消任务及其派生工作",
          who(j.bot_id) +
            "\n" +
            j.job_id +
            " · 当前分支 " +
            impact.ordinary +
            " · 独立 " +
            impact.independent +
            " · 其他 Bot " +
            (a.includeIndependent ? impact.totalOthers : impact.otherBots) +
            (a.includeIndependent ? "，包含独立下游" : "，保留独立下游"),
          () => {
            g.check("cancel");
            return e.cancel(j.job_id, a.includeIndependent, impact.digest);
          },
        );
      }
      case "connect_tasks":
      case "request_disconnect": {
        const remove = name === "request_disconnect",
          r = remove ? edge(g, a.edgeId, a.revision) : a;
        const source = card(g, r.sourceId),
          target = card(g, r.targetId);
        const setup: Setup = {
          sourceId: source.id,
          targetId: target.id,
          mode: remove ? "remove" : a.mode,
          autoSubmit: !remove && a.autoSubmit,
          ...(remove ? { edgeId: a.edgeId, revision: a.revision } : {}),
        };
        function checkAccess() {
          g.check("connect");
          if (setup.autoSubmit || setup.mode === "auto") g.check("run");
          if (setup.autoSubmit) g.check("result");
          if (!remove) requireSingleHop(g, target.id);
        }
        checkAccess();
        if (!remove) preflightTrigger(s, source.id, target.id);
        const impact = remove ? previewTriggerChange(s, setup) : undefined;
        const stopping = impact && (impact.jobs || impact.actions || impact.tickets);
        if (impact) {
          need(
            !impact.derived && !impact.outputs && impact.botIds.every((id) => g.pins.has(id)),
            unavailable,
          );
          if (stopping) g.check("cancel");
          setup.expectedImpact = impact.digest;
        }
        const summary =
          who(source.botId) + " / " + source.id + " → " + who(target.botId) + " / " + target.id;
        const details = impact
          ? "撤回 " +
            impact.pending +
            " 份投递 · 停止 " +
            impact.jobs +
            " 项任务 · 撤销 " +
            impact.tickets +
            " 张审批 · " +
            impact.unknown +
            " 项待核对"
          : (setup.mode === "auto" ? "自动接收" : "手动接收") +
            (setup.autoSubmit ? " · 自动提交" : "");
        return g.request(
          remove ? (stopping ? "断开触发线并停止关联任务" : "断开触发线") : "启用触发线",
          summary + "\n" + details,
          () => {
            checkAccess();
            if (stopping) g.check("cancel");
            need(
              canonical(card(g, source.id)) === canonical(source) &&
                canonical(card(g, target.id)) === canonical(target),
              stale,
            );
            return configureTrigger(e, setup);
          },
          remove ? "disconnect" : "connect",
        );
      }
      case "submit_form": {
        const r = edge(g, a.edgeId, a.revision),
          j = job(g, a.jobId);
        need(
          s.get("SELECT 1 FROM card_attempts WHERE card_id=? AND job_id=?", r.sourceId, j.job_id),
          invalid,
        );
        if (a.includeResult) result(g, a.jobId);
        g.check("run");
        const target = card(g, r.targetId);
        requireSingleHop(g, target.id);
        return g.request(
          "提交表单 · " + r.mode,
          who(j.bot_id) +
            " → " +
            who(target.botId) +
            "\n" +
            mobileText(
              [a.title, a.goal, a.checks, a.constraints].filter(Boolean).join("\n"),
              1824,
              true,
            ) +
            (a.includeResult ? "\n附上结果 " + j.job_id : ""),
          () => {
            g.check("connect");
            g.check("run");
            edge(g, a.edgeId, a.revision);
            requireSingleHop(g, target.id);
            if (a.includeResult) result(g, a.jobId);
            return g.withBudget(key, () =>
              submitLive(
                e,
                {
                  key,
                  jobId: a.jobId,
                  targets: [{ edgeId: a.edgeId, revision: a.revision }],
                  title: a.title,
                  goal: a.goal,
                  checks: a.checks,
                  constraints: a.constraints,
                  includeResult: a.includeResult,
                  newWork: false,
                },
                g.abort.signal,
                "agent",
              ),
            );
          },
        );
      }
      case "request_project": {
        const { preview, ...body } = a,
          p = g.previews.get(preview),
          team = { ...body, repo: g.repo, auto: false };
        need(
          p &&
            p.expires > e.clock() &&
            p.signature === hash(canonical({ ...team, key: undefined })),
          stale,
        );
        g.previews.delete(preview);
        return g.request(
          "发起项目 · 逐次审批外发",
          canonical({ ...team, key: undefined }),
          async () => {
            g.check("project");
            need(p.expires > e.clock(), stale);
            const root = await g.withBudget(preview, () =>
              e.coordinator.request({ ...team, key: preview, expected: p.pin }, g.abort.signal),
            );
            need(typeof root === "string", stale);
            g.roots.add(root);
            return { projectRoot: root };
          },
        );
      }
      case "set_project_state":
      case "request_revision": {
        const row = project(g, a.root);
        need(row.revision === a.revision, stale);
        const repair = name === "request_revision",
          choice = repair ? "repair" : a.choice;
        return g.request("项目变更 · " + choice, a.root + " · 版本 " + row.revision, () => {
          need(project(g, a.root).revision === row.revision, stale);
          const decide = () =>
            e.coordinator.decide(
              repair ? "resolve" : "state",
              { key, choice, root: a.root, revision: a.revision },
              g.abort.signal,
            );
          return repair ? g.withBudget(key, decide) : decide();
        });
      }
      default:
        need(false, invalid);
    }
  });
}
