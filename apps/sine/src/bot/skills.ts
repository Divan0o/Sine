import { NodeCrypto } from "./platform.ts";
import { botFor, jobFor, tier, type Bot } from "./domain.ts";
import { readIsolated, createSkillFile } from "./files.ts";
import { directory, hash, need, invalid, text } from "./guards.ts";
import type { BotStore } from "./store.ts";

type Skill = {
  id: string;
  botId: string;
  title: string;
  tools: string;
  digest: string;
  generation: number;
};
type Draft = { jobId: string; title: string; steps: string; required_tools: readonly string[] };
export function dryRun(bot: Bot, tools: readonly string[]) {
  need(
    tools.length > 0 &&
      tools.length <= 2 &&
      new Set(tools).size === tools.length &&
      tools.includes("provider.send"),
    invalid,
  );
  for (const tool of tools)
    need(
      tool === "provider.send" || (tool === "fs.read" && bot.autonomy_tier !== "L0_READONLY"),
      invalid,
    );
}
function source(s: BotStore, id: string) {
  const job = jobFor(s, id);
  const bot = botFor(s, job.bot_id);
  need(
    job.status === "completed" &&
      !JSON.parse(job.scope_json).project &&
      bot.status === "active" &&
      bot.auth_generation === job.auth_generation &&
      s.get(
        "SELECT 1 FROM action_executions WHERE job_id=? AND action_kind='provider.send' AND status='confirmed_success'",
        id,
      ),
    invalid,
  );
  return { job, bot: { ...bot, autonomy_tier: tier(s, job) } };
}
export function extract(s: BotStore, jobId: string): Draft {
  const { job, bot } = source(s, jobId);
  const lines = [
    job.input_prompt,
    ...(job.summary_md ?? "").split("\n").filter((line) => /^\s*(?:[-*]|\d+[.、])\s*/u.test(line)),
  ];
  const steps = lines
    .slice(0, 12)
    .map((line) => {
      try {
        return text(line, 3200, true);
      } catch {
        return "〔已隐藏，请补充步骤〕";
      }
    })
    .join("\n");
  return {
    jobId,
    title: text(bot.display_name + " 任务", 64),
    steps: text(steps.slice(0, 3600), 3600, true),
    required_tools: ["provider.send"],
  };
}
export function saveSkill(s: BotStore, d: Draft, now: number) {
  return s.tx(() => {
    const { bot } = source(s, d.jobId);
    return installDraft(s, bot, d, now, NodeCrypto.randomUUID());
  });
}
export function installDraft(
  s: BotStore,
  bot: Bot,
  d: Draft,
  now: number,
  id: string,
  resume = false,
) {
  need(s.db.isTransaction, invalid);
  dryRun(bot, d.required_tools);
  const title = text(d.title, 64);
  const steps = text(d.steps, 3600, true);
  need(!steps.includes("〔已隐藏"), invalid);

  const folder = directory(s.vault(bot), "skills");
  const digest = createSkillFile(folder, id, steps, resume);
  s.run(
    `INSERT INTO bot_skills(skill_id,bot_id,slug,title,file_path_rel,content_sha256,required_tools_json,max_risk_level,created_from_job_id,updated_at)
      VALUES(?,?,?,?,?,?,?,'L3',?,?)`,
    id,
    bot.bot_id,
    id,
    title,
    "skills/" + id + ".md",
    digest,
    JSON.stringify(d.required_tools),
    d.jobId,
    now,
  );
  s.event("skill", id, "created", now);
  return id;
}
export function skills(s: BotStore) {
  return s.all<Skill>(`SELECT skill_id id,k.bot_id botId,k.title,required_tools_json tools,content_sha256 digest,j.auth_generation generation
    FROM bot_skills k JOIN job_runs j ON j.job_id=k.created_from_job_id JOIN bots b ON b.bot_id=k.bot_id
    WHERE b.auth_generation=j.auth_generation ORDER BY k.updated_at DESC`);
}
export function skillPrompt(s: BotStore, bot: Bot, id: string, files: boolean) {
  const k = skills(s).find((k) => k.id === id && k.botId === bot.bot_id);
  need(k, invalid);
  const tools = JSON.parse(k.tools);
  dryRun(bot, tools);
  need(!tools.includes("fs.read") || files, invalid);
  const body = readIsolated(directory(s.vault(bot), "skills"), id + ".md");
  need(hash(body) === k.digest, invalid);
  return body;
}
