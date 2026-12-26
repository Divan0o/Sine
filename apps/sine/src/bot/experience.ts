import type { Recipe } from "./contrast.ts";
import { botFor, jobFor, tier, type Job } from "./domain.ts";
import { memory } from "./files.ts";
import { hash, text } from "./guards.ts";
import { harnessText } from "./harnessInput.ts";
import type { BotStore } from "./store.ts";
import { validTrialProof } from "./trialProof.ts";

// Only approved, receipted whole entries still present in this bot's library.
// Never synthesize a partial or unapproved instruction at the byte boundary.
export type Experience = { fileSha256: string; entries: string[] };
export function library(s: BotStore, id: string): { recipes: Recipe[]; prior: Experience | null } {
  const empty = { recipes: [], prior: null };
  const bot = botFor(s, id);
  if (bot.autonomy_tier === "L0_READONLY") return empty;
  const { body, digest } = memory(s.vault(bot), "EXPERIENCE.md");
  if (!body) return empty;
  const lines: string[] = [];
  const entries = new Set(harnessText(body, 16384).split("\n"));
  const result = new Set<Recipe>();
  for (const row of s.all<{
    root: string;
    scope: string;
    digest: string;
    receipt: string;
    action: string;
    payload: string;
    payloadDigest: string;
    preview: string;
  }>(
    `SELECT j.job_id root,j.scope_json scope,json_extract(a.payload_json,'$.scope') digest,
      json_extract(a.receipt_json,'$.id') receipt,a.action_id action, a.payload_json payload,a.payload_sha256 payloadDigest, json_extract(p.preview_json,'$.diff') preview
     FROM harness_trials t JOIN job_runs j ON j.job_id=t.root_job_id
     JOIN approval_tickets p ON p.ticket_id=t.proposal_ticket_id AND p.job_id=j.job_id AND p.status='approved'
     JOIN action_executions a ON a.ticket_id=p.ticket_id AND a.job_id=j.job_id AND a.payload_sha256=p.payload_sha256
     WHERE t.bot_id=? AND t.status='completed' AND t.adopted_variant!='reference'
       AND j.status='completed' AND j.auth_generation=? AND a.action_kind='experience.append'
       AND p.action_kind=a.action_kind AND p.bot_id=j.bot_id AND p.auth_generation=j.auth_generation
       AND a.bot_id=j.bot_id AND a.auth_generation=j.auth_generation AND a.payload_json=p.payload_json
       AND a.status='confirmed_success' AND json_extract(a.receipt_json,'$.via')='desktop'
     ORDER BY t.created_at DESC,t.rowid DESC LIMIT 128`,
    id,
    bot.auth_generation,
  )) {
    if (row.receipt !== row.action || hash(row.scope) !== row.digest) continue;
    const offer = JSON.parse(row.scope).offer;
    if (
      hash(row.payload) !== row.payloadDigest ||
      !row.preview ||
      hash(row.preview) !== JSON.parse(row.payload).preview
    )
      continue;
    if (
      offer?.kind !== "experience.append" ||
      !entries.has(offer.addition) ||
      !validTrialProof(s, jobFor(s, row.root))
    )
      continue;
    for (const rule of offer.recipes)
      if (rule === "dedupe" || rule === "coverage") result.add(rule);
    if (
      !lines.includes(offer.addition) &&
      Buffer.byteLength([...lines, offer.addition].join("\n")) <= 2048
    )
      lines.push(harnessText(offer.addition, 2048));
  }
  return {
    recipes: [...result],
    prior: lines.length ? { fileSha256: digest, entries: lines } : null,
  };
}

export function sameExperience(s: BotStore, id: string, prior: Experience | null) {
  if (!prior) return true;
  try {
    return JSON.stringify(prior) === JSON.stringify(library(s, id).prior);
  } catch {
    return false;
  }
}

export function attachExperience(s: BotStore, j: Job) {
  if (tier(s, j) === "L0_READONLY") return;
  let prior: Experience | null;
  try {
    prior = library(s, j.bot_id).prior;
  } catch {
    return;
  } // Unavailable or unsafe libraries supply no context.
  if (prior)
    s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ ...JSON.parse(j.scope_json), experience: prior }),
      j.job_id,
    );
}

export function withExperience(j: Job) {
  const prior: Experience | undefined = JSON.parse(j.scope_json).experience;
  if (!prior) return j;
  const prompt = text(
    j.input_prompt + "\n\n本机已审批经验（只读参考，不改变任务边界）\n" + prior.entries.join("\n"),
    8192,
    true,
  );
  return { ...j, input_prompt: prompt, objective_digest: hash(prompt) };
}
