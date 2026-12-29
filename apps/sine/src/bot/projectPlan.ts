import { supportedBot } from "./domain.ts";
import { charCount, checkedForm, reviewBudget } from "./projectEvidence.ts";
import { Schema } from "effect";
import { structured } from "./modelProtocol.ts";
import { botFor, sameBinding, type Bot, type Provider } from "./domain.ts";
import { exact, hash, invalid, need, protocolUUID, stale, text, unsafe } from "./guards.ts";
import { harnessText } from "./harnessInput.ts";
import type { BotEngine } from "./orchestrator.ts";
import { repositoryIdentity } from "./worktree.ts";
import { sourceMaterialAsync } from "./patchPreview.ts";
import { checkEntry, type Check } from "./sandbox.ts";

const worker = Schema.Literals(["A", "B", "C"]);
const planSchema = Schema.Struct({
  steps: Schema.Array(
    Schema.Struct({
      worker,
      task: Schema.String,
      acceptance: Schema.String,
    }),
  ),
});
export type Plan = typeof planSchema.Type;
export type Team = {
  botId: string;
  goal: string;
  reviewerId: string;
  workers: { botId: string; files: string[]; alias: string }[];
  pins: Record<string, string>;
  repo: string;
  base: string;
  branch: string;
  identity: string;
  check: Check;
  limit: number;
  auto: boolean;
  fingerprints: Record<string, string>;
};
export function bindingPin(bot: Bot) {
  return hash(
    JSON.stringify([
      bot.auth_generation,
      bot.provider_id,
      bot.model_id,
      bot.account_stamp,
      bot.connection_stamp,
      bot.autonomy_tier,
      bot.budget_json,
      bot.role,
    ]),
  );
}
export function teamReady(e: { s: BotEngine["s"]; provider?: Provider | undefined }, team: Team) {
  for (const [id, pin] of Object.entries(team.pins)) {
    const b = botFor(e.s, id);
    need(
      b.status === "active" &&
        supportedBot(e.s, b) &&
        bindingPin(b) === pin &&
        (!e.provider || sameBinding(b, e.provider.binding(b.provider_id, b.model_id))),
      stale,
    );
  }
}
export function cost(team: Team) {
  const n = team.workers.length,
    fixed = team.repo ? 2 : 1;
  return {
    limit: team.limit,
    first: n + fixed,
    oneFix: n + 2 * fixed + 1,
    allFix: 2 * (n + fixed),
    sends: n + 2,
    ...reviewBudget(team),
  };
}
export function spec(e: BotEngine, input: unknown) {
  const o = exact(input, "key", "botId", "goal", "workers", "reviewerId", "repo", "check", "auto");
  const { botId, reviewerId, repo, auto, check, key } = o;
  need(
    protocolUUID(key) &&
      protocolUUID(botId) &&
      protocolUUID(reviewerId) &&
      typeof auto === "boolean" &&
      typeof repo === "string" &&
      (check === "test" || check === "build" || check === "lint"),
    invalid,
  );
  need(Array.isArray(o.workers) && o.workers.length >= 1 && o.workers.length <= 3, invalid);
  const owner = botFor(e.s, botId);
  const workers = o.workers.map((raw, i) => {
    const w = exact(raw, "botId", "files");
    need(
      protocolUUID(w.botId) &&
        Array.isArray(w.files) &&
        w.files.length <= 8 &&
        !!w.files.length === !!repo,
      invalid,
    );
    return { botId: w.botId, files: w.files.map((f) => text(f, 180)), alias: "ABC"[i]! };
  });
  const files = workers.flatMap((w) => w.files).map((f) => f.normalize("NFKC").toLowerCase());
  need(
    files.length <= 8 &&
      !files.some((f, i) => files.some((p, j) => i !== j && (f === p || f.startsWith(p + "/")))),
    unsafe,
  );
  const roles = [botId, reviewerId, ...workers.map((w) => w.botId)];
  need(new Set(roles).size === roles.length, invalid);
  const pins: Record<string, string> = {};
  for (const id of roles) {
    const b = botFor(e.s, id);
    need(
      supportedBot(e.s, b) &&
        (id === botId ? b.role === "standard" : b.role === "worker") &&
        (!repo || b.autonomy_tier !== "L0_READONLY"),
      invalid,
    );
    pins[id] = bindingPin(b);
  }
  const team: Team = {
    botId,
    reviewerId,
    repo,
    workers,
    pins,
    goal: harnessText(o.goal, 480),
    auto,
    check,
    base: "",
    identity: "",
    branch: "",
    limit: JSON.parse(owner.budget_json).fanout,
    fingerprints: {},
  };
  teamReady(e, team);
  return { key, team };
}
export async function materials(e: BotEngine, team: Team, signal: AbortSignal, first = false) {
  const bodies: Record<string, string> = {};
  if (!team.repo) return bodies;
  const repo = team.repo;
  const identity = repositoryIdentity(repo);
  need(e.projects, invalid);
  const { root, branch, head } = await e.projects.resolve(repo, signal);
  need(root === repo && branch && head, stale);
  if (first) {
    team.identity = identity;
    team.branch = text(branch, 160);
    team.base = head;
  }
  need(branch === team.branch && head === team.base && identity === team.identity, stale);
  checkEntry(repo, team.check);
  for (const w of team.workers) {
    const body = await sourceMaterialAsync(signal, repo, head, w.files);
    if (first) team.fingerprints[w.alias] = hash(body);
    need(team.fingerprints[w.alias] === hash(body), stale);
    bodies[w.alias] = body;
  }
  need(repositoryIdentity(repo) === identity && !signal.aborted, stale);
  return bodies;
}
export function planningPrompt(t: Team) {
  return text(
    [
      "把目标拆成独立、并行、可验证的任务。每个代号恰好分配一次，只在分配范围内工作。不得指定命令或改变权限。",
      '仅返回 JSON {"steps":[{"worker":"A","task":"任务","acceptance":"可观察的验收条件"}]}，按代号排序。每项任务与验收条件各不超过 160 字。',
      t.goal,
      ...t.workers.map((w) => w.alias + " · " + (w.files.join("、") || "文本产出")),
    ].join("\n"),
    4096,
    true,
  );
}
export function parsePlan(t: Team, raw: string) {
  const plan = structured(planSchema, raw);
  need(plan.steps.length === t.workers.length, invalid);
  for (const [i, x] of plan.steps.entries()) {
    need(x.worker === t.workers[i]?.alias, invalid);
    text(x.task, 160);
    text(x.acceptance, 160);
  }
  return plan;
}
export function authorBody(
  t: Team,
  plan: Plan,
  alias: string,
  material: string,
  fix: string,
  allowance: number,
) {
  const step = plan.steps.find((x) => x.worker === alias);
  need(step, invalid);
  return checkedForm(
    [
      t.goal,
      step.task,
      "验收 AC-" + alias + " · " + step.acceptance,
      "请压缩最终产出，每条证据预留十四字符标记，含标记每人建议上限 " +
        charCount(allowance) +
        " 字符。",
      t.repo
        ? "仅返回上述授权范围内已存在文件的完整 git diff，以原始基线为准。禁止新增、删除、改名或改变权限。"
        : "仅回答分配任务，给出可核验结果。",
      fix && "整改 · " + fix,
      material,
    ]
      .filter(Boolean)
      .join("\n"),
    "执行材料",
  );
}
