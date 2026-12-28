import type { BotStore } from "./store.ts";
import type { BotEngine } from "./orchestrator.ts";
import { checkedHistory, validCheckpoint } from "./checkpoint.ts";
import { authorized, botFor, jobFor, tier, type Job } from "./domain.ts";
import { digestLabel, hash, invalid, need, protocolUUID, stale, text } from "./guards.ts";
import type { CodeScope } from "./codeJob.ts";
import { validateTarget } from "./worktree.ts";
import { sourceMaterial, sourceMaterialAsync } from "./patchPreview.ts";

export type SourceSelection = { repo: string; base: string; allowed: readonly string[] };
export type DeliveryEvidence = {
  replyHash?: string;
  selection?: SourceSelection;
  verificationOf?: string;
  digest: string;
};

// This is a companion to the draft v6 form table. Databases opened by the
// initial v6 client have no rows and keep all their original forms.
export const evidenceSchema = `CREATE TABLE IF NOT EXISTS form_evidence(
  submission_id TEXT PRIMARY KEY REFERENCES form_submissions(id),
  binding TEXT NOT NULL, body_digest TEXT NOT NULL
)`;

export function formBody(fields: string[], reply: string, material: string) {
  const prefix = [...fields, material].filter(Boolean).join("\n");
  if (!reply) return text(prefix, 3500, true);
  const full = prefix + "\n已确认交付物\n" + reply;
  if (full.length <= 3500) return text(full, 3500, true);
  // Never present a partial patch as executable input. The submission binds
  // the exact source job and the digest, the UI explicitly labels excerpts.
  const patch = /^diff --git |^```(?:patch|diff)/mu.test(reply);
  const notice = patch ? "补丁仅引用，完整版本需通过开发交付核验" : "终稿节选，完整内容见来源轮次";
  const header = prefix + "\n" + notice + " · SHA-256 短标识 " + digestLabel(hash(reply)) + "\n";
  need(header.length < 3500, invalid);
  const excerpt = patch
    ? ""
    : reply.slice(0, 3499 - header.length).replace(/[\uD800-\uDBFF]$/u, "") + "…";
  return text(header + excerpt, 3500, true);
}

export async function prepareBinding(p: SourceSelection, signal: AbortSignal) {
  validateTarget(p.repo);
  const material = await sourceMaterialAsync(signal, p.repo, p.base, p.allowed);
  return { material, binding: { selection: p, digest: hash(material) } };
}

export function sourceBinding(p: SourceSelection) {
  validateTarget(p.repo);
  const material = sourceMaterial(p.repo, p.base, p.allowed);
  return { material, binding: { selection: p, digest: hash(material) } };
}

export function checkSelection(s: BotStore, j: Job, p: SourceSelection) {
  const selection = JSON.parse(j.scope_json).selection as SourceSelection | undefined;
  if (!selection) return;
  need(
    selection.repo === p.repo &&
      selection.base === p.base &&
      p.allowed.every((name) => selection.allowed.includes(name)),
    stale,
  );
  need(validCheckpoint(s, j), stale);
}

// An explicit desktop transfer freezes an already checked revision. A test
// worker can only reproduce that precise tree. It cannot propose a merge.
export function verifiedTree(e: BotEngine, source: Job, id: string) {
  const { s } = e;
  need(protocolUUID(id), invalid);
  const job = jobFor(s, id);
  const code = JSON.parse(job.scope_json) as CodeScope;
  const patch = code.workerPatch;
  need(
    job.workspace_mode === "git_worktree" &&
      job.status === "needs_approval" &&
      job.parent_job_id === source.job_id &&
      job.root_job_id === source.root_job_id &&
      job.bot_id === source.bot_id &&
      patch &&
      patch.sourceJobId === source.job_id &&
      code.change &&
      code.change.head === patch.baseHead &&
      patch.appliedTree === patch.tree &&
      hash(patch.patch) === patch.patchHash &&
      authorized(s, job, e.provider) &&
      botFor(s, source.bot_id).role === "worker" &&
      tier(s, source) !== "L0_READONLY",
    stale,
  );
  const checks = checkedHistory(s, job).filter((a) => a.status !== "cancelled");
  const last = checks.at(-1);
  need(
    last?.action_kind === "sandbox.run" &&
      last.status === "confirmed_success" &&
      last.ticket_id &&
      checks.some(
        (a) =>
          a.action_kind === "worktree.apply" && a.status === "confirmed_success" && a.ticket_id,
      ) &&
      s.get(
        "SELECT 1 FROM approval_tickets WHERE job_id=? AND action_kind='worktree.merge' AND status='pending' AND expires_at>?",
        id,
        e.clock(),
      ),
    stale,
  );
  const proof = JSON.parse(last.receipt_json ?? "null");
  need(proof?.id === last.action_id && proof.tree === patch.tree && proof.exitCode === 0, stale);
  const digest = hash(
    JSON.stringify([
      job.job_id,
      last.action_id,
      patch.patchHash,
      patch.tree,
      patch.baseHead,
      code.check,
      code.repo,
    ]),
  );
  const material = [
    "独立复验 · " + code.check + " · 上次退出码 0",
    "基线 " + digestLabel(patch.baseHead),
    "受检树 " + digestLabel(patch.tree),
    "补丁 SHA-256 短标识 " + digestLabel(patch.patchHash),
    "仅执行所选检查，其余未测。应用及检查分别审批，不合并。",
  ].join("\n");
  return {
    material,
    binding: { verificationOf: id, digest },
    code: {
      repo: code.repo,
      check: code.check,
      workerPatch: {
        sourceJobId: source.job_id,
        allowed: patch.allowed,
        baseHead: patch.baseHead,
        tree: patch.tree,
        patchHash: patch.patchHash,
        repoDigest: patch.repoDigest,
        paths: patch.paths,
        patch: patch.patch,
      },
    },
  };
}

export function readEvidence(s: BotStore, delivery: string, body: string) {
  const row = s.get<{ binding: string; body_digest: string }>(
    "SELECT binding,body_digest FROM form_evidence JOIN form_deliveries USING(submission_id) WHERE id=?",
    delivery,
  );
  if (!row) return;
  need(row.body_digest === hash(body), stale);
  return JSON.parse(row.binding) as DeliveryEvidence;
}
