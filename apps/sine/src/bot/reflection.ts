import { evaluatorVersion, readTrialProof } from "./trialProof.ts";
import { requestApproval } from "./approvals.ts";
import { behavioralContrast } from "./behavioralContrast.ts";
import type { ProbeInput, Recipe } from "./contrast.ts";
import { botFor, jobFor, transition, type Job, type Action } from "./domain.ts";
import { library } from "./experience.ts";
import {
  hash,
  invalid,
  need,
  safeIssue,
  stale,
  text,
  unsafe,
  routineUnavailable,
  libraryFull,
  experienceFull,
} from "./guards.ts";
import { harnessText, requestHash, type TrialInput, type Target } from "./harnessInput.ts";
import { assertAction, claimAction, localReceipt } from "./ledger.ts";
import { previewAppend, reapprove } from "./memory.ts";
import type { BotEngine } from "./orchestrator.ts";
import { dryRun, installDraft } from "./skills.ts";

const kinds = {
  "EXPERIENCE.md": "experience.append",
  "MEMORY.md": "memory.append",
  "skills/*.md": "skill.draft",
  prompt_template: "routine.prompt",
} as const;
type Offer = {
  evaluator: typeof evaluatorVersion;
  kind: (typeof kinds)[Target];
  recipes: Recipe[];
  addition: string;
  routineId?: string;
};

export function approvedRecipes(e: BotEngine, id: string): Recipe[] {
  return library(e.s, id).recipes;
}

function skill(j: Job, offer: Offer) {
  return {
    jobId: j.job_id,
    title: "实测清单 · " + offer.addition.split(" · ")[0],
    steps: harnessText(offer.addition, 3600),
    required_tools: ["provider.send"],
  };
}

function ruleFor(e: BotEngine, j: Job, offer: Offer) {
  const id = offer.routineId;
  need(id, invalid);
  const rule = e.s.get<{ name: string; prompt_template: string }>(
    "SELECT name,prompt_template FROM bot_routines WHERE routine_id=? AND bot_id=? AND auth_generation=?",
    id,
    j.bot_id,
    j.auth_generation,
  );
  return rule
    ? { id, name: rule.name, body: rule.prompt_template, base: hash(rule.prompt_template) }
    : undefined;
}
function prompt(e: BotEngine, j: Job, offer: Offer, rule: ReturnType<typeof ruleFor>) {
  if (!rule) return;
  const { body, base, id } = rule;
  const bot = botFor(e.s, j.bot_id);
  try {
    const next = harnessText([body, offer.addition].filter(Boolean).join("\n"), 3600);
    e.routines.checkPrompt(id, bot, next);
    const diff = [
      "例程 · " + text(rule.name, 64),
      "仅追加提示词，触发与权限不变。",
      body,
      "+ " + offer.addition,
    ]
      .filter(Boolean)
      .join("\n");
    return { base, target: hash(next), next, diff, id };
  } catch (error) {
    // An append may not fit the current Skill, file slot or content policy.
    // The already measured comparison remains valid on its own.
    if (![unsafe, invalid, stale].includes(safeIssue(error))) throw error;
    return;
  }
}

function review(
  e: BotEngine,
  j: Job,
  offer: Offer,
  now: number,
  draft: ReturnType<typeof prompt>,
  conflict = false,
) {
  if (offer.kind === "skill.draft") {
    const d = skill(j, offer);
    dryRun(botFor(e.s, j.bot_id), d.required_tools);
    requestApproval(e.s, j, now, undefined, {
      kind: offer.kind,
      preview: [d.title, "所需工具 · 发送至指定模型，仍须逐次审批。", d.steps].join("\n"),
    });
  } else if (offer.kind === "routine.prompt") {
    need(draft, routineUnavailable);
    const { base, target, diff } = draft;
    requestApproval(
      e.s,
      j,
      now,
      { base, target, diff, conflict },
      { kind: offer.kind, preview: diff },
    );
  } else need(false, invalid);
}

export function composeTrial(
  e: BotEngine,
  j: Job,
  p: TrialInput,
  input: ProbeInput,
  outputs: readonly string[],
  now: number,
  overCapacity: boolean,
) {
  need(JSON.parse(j.scope_json).request === requestHash(p) && j.bot_id === p.botId, stale);
  publishTrial(e, j, p, behavioralContrast(p, input, outputs), outputs, now, overCapacity);
}

export function publishTrial(
  e: BotEngine,
  j: Job,
  p: Pick<TrialInput, "target" | "routineId">,
  result: ReturnType<typeof behavioralContrast>,
  outputs: readonly string[],
  now: number,
  overCapacity: boolean,
) {
  const { s } = e;
  const scope = JSON.parse(j.scope_json);
  const { adopted, recipes, instruction, evidence } = result;
  need(s.db.isTransaction && scope.target === p.target, stale);
  const number = s.get<{ n: number }>(
    "SELECT rowid n FROM harness_trials WHERE trial_id=?",
    scope.harness,
  );
  need(number, stale);
  const ordinal = String(number.n).replace(/[0-9]/gu, (n) =>
    "〇一二三四五六七八九".charAt(Number(n)),
  );
  const readonly = botFor(s, j.bot_id).autonomy_tier === "L0_READONLY";
  let offer: Offer | undefined =
    (recipes.length || scope.modelPlan) && evidence && instruction && !readonly && !overCapacity
      ? {
          evaluator: evaluatorVersion,
          kind: kinds[p.target],
          recipes,
          addition: harnessText("对照 " + ordinal + " · " + evidence + "。" + instruction),
          ...(p.routineId ? { routineId: p.routineId } : {}),
        }
      : undefined;
  // A full library does not invalidate a measured result. Compute the
  // exact diff before sealing the report and use this same base for approval.
  let file: ReturnType<typeof previewAppend> | undefined;
  let draft: ReturnType<typeof prompt>;
  let notice = overCapacity ? experienceFull : readonly ? "当前为只读档位，不生成写入提案。" : "";
  if (offer && (p.target === "EXPERIENCE.md" || p.target === "MEMORY.md")) {
    try {
      file = previewAppend(s, j, p.target, offer.addition);
    } catch (error) {
      const issue = safeIssue(error);
      if (issue !== libraryFull && issue !== experienceFull) throw error;
      notice = issue;
      offer = undefined;
    }
  }
  if (offer?.kind === "routine.prompt") {
    draft = prompt(e, j, offer, ruleFor(e, j, offer));
    if (!draft) {
      notice = routineUnavailable;
      offer = undefined;
    }
  }
  const summary = text([result.summary, notice].filter(Boolean).join("\n"), 1200, true);
  need(
    s.run(
      `UPDATE harness_trials SET status='completed',contrast_summary_md=?,adopted_variant=?,composed_md=?,updated_at=?
    WHERE trial_id=? AND bot_id=? AND root_job_id=? AND status='running'`,
      summary,
      adopted,
      result.composed,
      now,
      scope.harness,
      j.bot_id,
      j.job_id,
    ) === 1,
    stale,
  );
  s.event("harness_trial", scope.harness, "completed", now);
  const selected =
    adopted === "combined"
      ? result.composed
      : outputs[adopted === "reference" ? 0 : adopted === "general" ? 1 : 2];
  need(selected, invalid);
  if (scope.modelPlan && offer)
    s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ ...scope, offer }),
      j.job_id,
    );
  s.run(
    "UPDATE job_runs SET summary_md=?,scope_json=? WHERE job_id=?",
    selected,
    JSON.stringify({ ...scope, offer, proof: readTrialProof(s, scope.harness, j.job_id).digest }),
    j.job_id,
  );
  const root = jobFor(s, j.job_id);
  if (!offer) transition(s, root, "completed", now);
  else if (file)
    requestApproval(s, root, now, file.change, { kind: offer.kind, preview: file.preview });
  else review(e, root, offer, now, draft);
}

// Skill publication and prompt updates have no general purpose dispatch
// route. An interrupted skill write may resume only at its own action UUID.
export function applyDraft(e: BotEngine, a: Action) {
  const { s, clock } = e;
  const kind = a.action_kind;
  need(kind === "skill.draft" || kind === "routine.prompt", invalid);
  const resume = a.status === "executing";
  // A file needs a durable intent before publication. A routine is entirely
  // in SQLite, so claim, update and receipt commit or roll back together.
  const claim = () => claimAction(s, jobFor(s, a.job_id), e.provider, a, kind, clock());
  const intent = resume ? a : kind === "skill.draft" ? s.tx(claim) : undefined;
  return s.tx(() => {
    const claimed = intent ?? claim();
    const j = jobFor(s, a.job_id),
      now = clock();
    assertAction(s, j, e.provider, claimed, kind);
    const b = botFor(s, j.bot_id);
    const offer: Offer = JSON.parse(j.scope_json).offer;
    need(offer.kind === kind && b.autonomy_tier !== "L0_READONLY", stale);
    if (kind === "skill.draft") {
      installDraft(s, b, skill(j, offer), now, a.action_id, resume);
    } else {
      const approved = JSON.parse(a.payload_json),
        rule = ruleFor(e, j, offer);
      if (!rule || rule.base !== approved.base)
        return reapprove(s, j, a, now, () =>
          review(e, j, offer, now, prompt(e, j, offer, rule), true),
        );
      const current = prompt(e, j, offer, rule);
      if (!current || hash(current.diff) !== approved.preview)
        return reapprove(s, j, a, now, () => review(e, j, offer, now, current, true));
      need(
        approved.target === current.target &&
          s.run(
            "UPDATE bot_routines SET prompt_template=?,updated_at=? WHERE routine_id=? AND bot_id=? AND auth_generation=?",
            current.next,
            now,
            current.id,
            j.bot_id,
            j.auth_generation,
          ) === 1,
        stale,
      );
      s.event("routine", current.id, "prompt_updated", now);
    }
    localReceipt(s, j, claimed, now);
    return true;
  });
}
