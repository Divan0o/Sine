import { liveDelivery } from "./forms.ts";
import { requestApproval } from "./approvals.ts";
import { checkedHistory, saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import type { CodeScope } from "./codeJob.ts";
import {
  actionsFor,
  authorized,
  botFor,
  delegable,
  isTrialJob,
  jobFor,
  tier,
  transition,
  type Action,
  type Job,
} from "./domain.ts";
import { badCheckpoint, hash, invalid, need, protocolUUID, stale, text, unsafe } from "./guards.ts";
import { claimAction, localReceipt } from "./ledger.ts";
import type { BotEngine } from "./orchestrator.ts";
import { applyPreview, previewPatch } from "./patchPreview.ts";
import { fitsBudget, type Level } from "./policy.ts";
import type { Check } from "./sandbox.ts";
import { formatDiff, projectTarget, validateTarget, Worktree, type Base } from "./worktree.ts";

export type WorkerPatchMeta = {
  sourceJobId: string;
  allowed: string[];
  baseHead: string;
  tree: string;
  patchHash: string;
  repoDigest: string;
  worktreeDigest?: string;
  paths: string[];
  patch: string;
  appliedTree?: string;
};

export type WorkerPatchInput = {
  jobId: string;
  repo: string;
  base: string;
  allowed: readonly string[];
  check: Check;
  key: string;
};

const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const SHA256 = /^[a-f0-9]{64}$/u;
const MAX_PATCH_BYTES = 60_000;
const labels: Record<Check, string> = {
  test: "运行测试 test.mjs",
  build: "构建 build.mjs",
  lint: "静态检查 index.js",
};
const levelRank = new Map<Level, number>([
  ["L0_READONLY", 0],
  ["L1A_FILE_IO", 1],
  ["L1B_SANDBOX_EXEC", 2],
]);
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function intersectTier(a: Level, b: Level): Level {
  return (levelRank.get(a) ?? 0) <= (levelRank.get(b) ?? 0) ? a : b;
}

function sortAllowed(allowed: readonly string[]): string[] {
  need(Array.isArray(allowed) && allowed.length > 0 && allowed.length <= 256, unsafe);
  const copy = [...allowed];
  need(
    copy.every((p) => typeof p === "string"),
    unsafe,
  );
  copy.sort(byCode);
  return copy;
}

function actionDigests(actions: Action[]) {
  return actions.map((a) => [
    a.action_id,
    a.bot_id,
    a.action_kind,
    a.ticket_id,
    a.external_idem_key,
    a.payload_sha256,
    hash(a.payload_json),
    a.status,
    a.attempt_count,
    a.auth_generation,
    hash(a.receipt_json ?? ""),
  ]);
}

// Strictly extract either a single fenced diff/patch block or a pure unified diff.
// Never scrape host directories or combine multiple patches.
export function extractPatch(reply: string): string {
  need(typeof reply === "string" && reply.length > 0, unsafe);
  need(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r/u.test(reply), unsafe);
  const lines = reply.split("\n");
  const fences: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^[ \t]*`{3,}/u.test(lines[i]!)) fences.push(i);
  }
  let raw: string;
  if (fences.length > 0) {
    need(fences.length === 2, unsafe);
    const open = fences[0]!;
    const close = fences[1]!;
    need(
      /^```(?:diff|patch)[ \t]*$/u.test(lines[open]!) && /^```[ \t]*$/u.test(lines[close]!),
      unsafe,
    );
    for (let i = 0; i < lines.length; i++) {
      if (i < open || i > close) need(!lines[i]!.startsWith("diff --git "), unsafe);
    }
    raw = lines.slice(open + 1, close).join("\n");
    if (raw.length > 0 && !raw.endsWith("\n")) raw += "\n";
  } else {
    let start = 0;
    while (start < lines.length && lines[start] === "") start++;
    raw = lines.slice(start).join("\n");
    if (raw.length > 0 && !raw.endsWith("\n")) raw += "\n";
  }
  need(raw.startsWith("diff --git ") && Buffer.byteLength(raw, "utf8") <= MAX_PATCH_BYTES, unsafe);
  return raw;
}

function verifiedSource(e: BotEngine, jobId: string): Job {
  const { s, provider } = e;
  need(protocolUUID(jobId), invalid);
  const src = jobFor(s, jobId);
  const worker = botFor(s, src.bot_id);
  need(
    worker.role === "worker" &&
      worker.status === "active" &&
      !isTrialJob(src) &&
      src.status === "completed" &&
      src.workspace_mode === "task_folder" &&
      liveDelivery(s, src) &&
      authorized(s, src, provider),
    stale,
  );
  need(tier(s, src) !== "L0_READONLY" && worker.autonomy_tier !== "L0_READONLY", invalid);
  const fromHandoff =
    !!src.parent_job_id &&
    ["handoff", "cli"].includes(src.trigger_source) &&
    !!s.get(
      "SELECT 1 FROM handoff_edges WHERE to_job_id=? AND to_bot_id=? AND status='completed'",
      src.job_id,
      src.bot_id,
    );
  need(fromHandoff, invalid);

  const saved = JSON.parse(src.checkpoint_json ?? "null");
  let allActions: Action[];
  if (src.scope_json === "{}") {
    allActions = actionsFor(s, src.job_id);
    need(
      saved &&
        !Object.hasOwn(saved, "scope") &&
        saved.session_id === src.thread_id &&
        saved.objective === src.objective_digest &&
        hash(src.input_prompt) === src.objective_digest &&
        (!src.thinking_level || saved.thinking_level === src.thinking_level) &&
        JSON.stringify(saved.actions) === JSON.stringify(actionDigests(allActions)),
      badCheckpoint,
    );
  } else {
    allActions = checkedHistory(s, src);
  }

  const actions = allActions.filter((a) => a.status !== "cancelled");
  need(actions.length > 0, invalid);
  const send = actions.at(-1)!;
  need(
    actions.every(
      (a) =>
        a.status === "confirmed_success" &&
        (a === send ? a.action_kind === "provider.send" : a.action_kind === "handoff_escalation"),
    ),
    invalid,
  );
  need(
    send.ticket_id !== null &&
      send.job_id === src.job_id &&
      send.bot_id === src.bot_id &&
      send.auth_generation === src.auth_generation &&
      send.payload_sha256 === hash(send.payload_json),
    invalid,
  );
  need(
    s.get(
      `SELECT 1 FROM approval_tickets WHERE ticket_id=? AND job_id=? AND bot_id=? AND auth_generation=?
       AND action_kind='provider.send' AND status='approved' AND payload_sha256=? AND payload_json=?`,
      send.ticket_id,
      src.job_id,
      src.bot_id,
      src.auth_generation,
      send.payload_sha256,
      send.payload_json,
    ),
    invalid,
  );
  const sendPayload = JSON.parse(send.payload_json);
  need(
    sendPayload?.session === src.thread_id &&
      sendPayload?.model === src.model_id &&
      sendPayload?.objective === src.objective_digest &&
      (!src.thinking_level || sendPayload?.thinking_level === src.thinking_level),
    invalid,
  );
  const receipt = JSON.parse(send.receipt_json ?? "null");
  need(
    receipt &&
      typeof receipt === "object" &&
      (receipt.via === undefined || receipt.via === null) &&
      receipt.outcome === "success" &&
      typeof receipt.id === "string" &&
      /^[a-zA-Z0-9_-]{1,100}$/u.test(receipt.id) &&
      receipt.id !== "manual" &&
      typeof receipt.reply === "string" &&
      receipt.reply.length > 0 &&
      typeof src.summary_md === "string" &&
      src.summary_md.length > 0 &&
      receipt.reply === src.summary_md &&
      saved?.provider_thread_id === receipt.id,
    invalid,
  );
  return src;
}

function assertSameRequest(
  existing: Job,
  p: WorkerPatchInput,
  allowed: readonly string[],
  expected?: { tree: string; patchHash: string; repoDigest: string },
) {
  const prevScope = JSON.parse(existing.scope_json) as CodeScope;
  const wp = prevScope.workerPatch;
  need(
    !isTrialJob(existing) &&
      existing.workspace_mode === "git_worktree" &&
      prevScope.repo === p.repo &&
      prevScope.check === p.check &&
      !!wp &&
      wp.sourceJobId === p.jobId &&
      wp.baseHead === p.base &&
      wp.allowed.length === allowed.length &&
      wp.allowed.every((x, i) => x === allowed[i]) &&
      (!expected ||
        (wp.tree === expected.tree &&
          wp.patchHash === expected.patchHash &&
          wp.repoDigest === expected.repoDigest)),
    invalid,
  );
}

function formatApplyPreview(base: Base, allowed: readonly string[], diff: string) {
  return text(
    [
      "应用到隔离工作树 · " + projectTarget(base),
      "获准文件 " + allowed.join(", "),
      formatDiff(diff),
    ].join("\n"),
    65536,
    true,
  );
}

function current(e: BotEngine, id: string) {
  need(!e.closing, stale);
  const j = jobFor(e.s, id);
  need(
    tier(e.s, j) !== "L0_READONLY" &&
      j.status === "running" &&
      authorized(e.s, j, e.provider) &&
      validCheckpoint(e.s, j),
    stale,
  );
  return j;
}

function claim(
  e: BotEngine,
  id: string,
  kind: "worktree.apply" | "sandbox.run" | "worktree.merge",
  action: Action,
) {
  const { s, provider, clock } = e;
  return s.tx(() => claimAction(s, current(e, id), provider, action, kind, clock()));
}

export async function proposeWorkerPatch(
  e: BotEngine,
  p: WorkerPatchInput,
  signal: AbortSignal,
): Promise<string> {
  need(!e.closing && !signal.aborted, stale);
  need(
    e.projects &&
      protocolUUID(p.jobId) &&
      protocolUUID(p.key) &&
      Object.hasOwn(labels, p.check) &&
      typeof p.base === "string" &&
      OID.test(p.base),
    invalid,
  );
  validateTarget(p.repo);
  const allowed = sortAllowed(p.allowed);
  const { s, clock, projects } = e;

  const existingId = s.tx(() => {
    const previous = s.get<Job>("SELECT * FROM job_runs WHERE idempotency_key=?", p.key);
    if (!previous) return null;
    assertSameRequest(previous, p, allowed);
    return previous.job_id;
  });
  if (existingId) {
    if (!e.active.has(existingId) && jobFor(s, existingId).status === "running") {
      e.schedule(existingId);
    }
    if (e.active.has(existingId)) await e.active.get(existingId);
    return existingId;
  }

  // Preflight source job, permission intersection, budget, depth, diff extraction and patch preview
  // before allocating any internal work-unit job, worktree, branch or approval ticket.
  const preflight = s.tx(() => {
    const src = verifiedSource(e, p.jobId);
    const root = jobFor(s, src.root_job_id);
    const worker = botFor(s, src.bot_id);
    const effective = intersectTier(delegable(tier(s, src)), delegable(worker.autonomy_tier));
    need(effective !== "L0_READONLY", invalid);
    const count = s.get<{ n: number }>(
      "SELECT count(*) n FROM job_runs WHERE root_job_id=? AND parent_job_id IS NOT NULL",
      root.job_id,
    )!.n;
    const limit = JSON.parse(botFor(s, root.bot_id).budget_json).fanout;
    need(fitsBudget(src.depth + 1, count, limit, 1), invalid);
    return { reply: src.summary_md! };
  });

  const patch = extractPatch(preflight.reply);
  const patchHash = hash(patch);
  const resolved = await projects.resolve(p.repo, signal);
  need(!e.closing && !signal.aborted, stale);
  need(
    resolved.root === p.repo &&
      resolved.branch &&
      resolved.head === p.base &&
      OID.test(resolved.head),
    stale,
  );
  text(resolved.branch, 160);
  const pre = previewPatch(p.repo, p.base, patch, allowed);
  need(!e.closing && !signal.aborted, stale);
  need(SHA256.test(pre.digest) && OID.test(pre.tree) && pre.paths.length > 0, invalid);

  const id = s.tx(() => {
    const previous = s.get<Job>("SELECT * FROM job_runs WHERE idempotency_key=?", p.key);
    if (previous) {
      assertSameRequest(previous, p, allowed, {
        tree: pre.tree,
        patchHash,
        repoDigest: pre.digest,
      });
      return previous.job_id;
    }
    const src = verifiedSource(e, p.jobId);
    const root = jobFor(s, src.root_job_id);
    const worker = botFor(s, src.bot_id);
    const effective = intersectTier(delegable(tier(s, src)), delegable(worker.autonomy_tier));
    need(effective !== "L0_READONLY", invalid);
    const count = s.get<{ n: number }>(
      "SELECT count(*) n FROM job_runs WHERE root_job_id=? AND parent_job_id IS NOT NULL",
      root.job_id,
    )!.n;
    const limit = JSON.parse(botFor(s, root.bot_id).budget_json).fanout;
    need(fitsBudget(src.depth + 1, count, limit, 1), invalid);
    need(src.summary_md === preflight.reply, stale);

    const childId = e.enqueue(
      { botId: src.bot_id, key: p.key, prompt: labels[p.check] },
      null,
      "handoff",
    );
    const scope: CodeScope = {
      repo: p.repo,
      check: p.check,
      effective,
      workerPatch: {
        sourceJobId: src.job_id,
        allowed,
        baseHead: p.base,
        tree: pre.tree,
        patchHash,
        repoDigest: pre.digest,
        paths: pre.paths,
        patch,
      },
    };
    s.run(
      "UPDATE job_runs SET parent_job_id=?,root_job_id=?,depth=?,workspace_mode='git_worktree',git_branch=?,scope_json=? WHERE job_id=?",
      src.job_id,
      root.job_id,
      src.depth + 1,
      "sine/" + childId,
      JSON.stringify(scope),
      childId,
    );
    const job = jobFor(s, childId);
    need(tier(s, job) !== "L0_READONLY" && authorized(s, job, e.provider), invalid);
    transition(s, job, "running", clock());
    saveCheckpoint(s, job);
    return childId;
  });

  if (!e.active.has(id) && jobFor(s, id).status === "running") e.schedule(id);
  if (e.active.has(id)) await e.active.get(id);
  return id;
}

export async function runWorkerPatch(e: BotEngine, id: string, signal: AbortSignal) {
  const { s, clock, projects, sandbox } = e;
  need(projects, invalid);
  const j = current(e, id);
  const scope: CodeScope = JSON.parse(j.scope_json);
  const wp = scope.workerPatch;
  need(wp && OID.test(wp.baseHead) && OID.test(wp.tree) && SHA256.test(wp.repoDigest), invalid);
  need(hash(wp.patch) === wp.patchHash, stale);

  const actions = actionsFor(s, id).filter((x) => x.status !== "cancelled");
  const last = actions.at(-1);
  if (last?.status === "confirmed_failed") return;
  const applyAction = actions.find((x) => x.action_kind === "worktree.apply");
  const sandboxAction = actions.find((x) => x.action_kind === "sandbox.run");
  const mergeAction = actions.find((x) => x.action_kind === "worktree.merge");
  const cwd = j.workspace_path;
  const workspace = new Worktree(cwd, id, signal);

  if (mergeAction) {
    need(
      scope.change &&
        applyAction?.status === "confirmed_success" &&
        applyAction.ticket_id &&
        sandboxAction?.status === "confirmed_success" &&
        sandboxAction.ticket_id,
      stale,
    );
    if (mergeAction.status !== "confirmed_success") {
      need(scope.change.head === wp.baseHead, stale);
      need((await workspace.treeOf(scope.change, scope.change.commit)) === wp.tree, stale);
      const key = claim(e, id, "worktree.merge", mergeAction);
      await workspace.merge(scope.change);
      s.tx(() => localReceipt(s, current(e, id), key, clock()));
    }
    return e.finishJob(current(e, id));
  }

  const persist = () =>
    s.tx(() => {
      current(e, id);
      s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(scope), id);
      saveCheckpoint(s, jobFor(s, id));
    });

  if (!scope.base) {
    const base = await workspace.plan(projects, scope.repo);
    need(base.head === wp.baseHead, stale);
    scope.base = base;
    scope.prepared = false;
    persist();
  }
  need(scope.base.repo === scope.repo && scope.base.head === wp.baseHead, stale);

  if (scope.prepared === false) {
    await workspace.checkout(projects, scope.base);
    const before = await workspace.checkpoint(scope.repo, "before");
    scope.checkpoints = before ? { before } : {};
    scope.prepared = true;
    persist();
  }

  // Stage 1: Independent L2 worktree.apply bound to full diff, tree, base and allowed scope.
  if (!applyAction || applyAction.status !== "confirmed_success") {
    await workspace.pristine(scope.base);
    const wtPre = previewPatch(cwd, scope.base.head, wp.patch, wp.allowed);
    need(
      wtPre.tree === wp.tree &&
        wtPre.paths.length === wp.paths.length &&
        wtPre.paths.every((p, i) => p === wp.paths[i]),
      stale,
    );
    if (!applyAction) {
      const diffPreview = formatApplyPreview(scope.base, wp.allowed, wtPre.diff);
      s.tx(() => {
        current(e, id);
        scope.workerPatch = { ...wp, worktreeDigest: wtPre.digest };
        s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(scope), id);
        requestApproval(s, jobFor(s, id), clock(), undefined, {
          kind: "worktree.apply",
          preview: diffPreview,
        });
      });
      return;
    }
    need(
      applyAction.ticket_id &&
        wp.worktreeDigest &&
        SHA256.test(wp.worktreeDigest) &&
        wtPre.digest === wp.worktreeDigest,
      stale,
    );
    const repoPre = previewPatch(scope.base.repo, scope.base.head, wp.patch, wp.allowed);
    need(repoPre.digest === wp.repoDigest && repoPre.tree === wp.tree, stale);
    const key = claim(e, id, "worktree.apply", applyAction);
    need(!e.closing && !signal.aborted, stale);
    const appliedTree = applyPreview(cwd, scope.base.head, wp.patch, wp.allowed, wp.worktreeDigest);
    need(appliedTree === wp.tree, stale);
    if (e.closing || jobFor(s, id).status !== "running") return;
    s.tx(() => {
      const job = current(e, id);
      localReceipt(s, job, key, clock(), true);
      scope.workerPatch = { ...wp, appliedTree };
      s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(scope), id);
      saveCheckpoint(s, jobFor(s, id));
    });
  }

  // Stage 2: Independent L2 sandbox.run (never automatic even for L1B_SANDBOX_EXEC).
  const activeApply = actionsFor(s, id).find(
    (x) => x.action_kind === "worktree.apply" && x.status !== "cancelled",
  );
  need(activeApply?.status === "confirmed_success" && activeApply.ticket_id, stale);

  if (!sandboxAction || sandboxAction.status !== "confirmed_success") {
    await workspace.verifyApplied(scope.base, wp.tree);
    if (!sandboxAction) {
      s.tx(() =>
        requestApproval(s, current(e, id), clock(), undefined, {
          kind: "sandbox.run",
          preview:
            projectTarget(scope.base!) + " · " + labels[scope.check] + " · " + "只读副本，临时产物单独隔离",
        }),
      );
      return;
    }
    need(sandboxAction.ticket_id, stale);
    const ready = await sandbox.available(cwd, id);
    if (e.closing) return;
    if (!ready) {
      e.block(id);
      return;
    }
    await workspace.verifyApplied(scope.base, wp.tree);
    const key = claim(e, id, "sandbox.run", sandboxAction);
    const ok = await sandbox.run(cwd, id, scope.check,true);
    if (e.closing || jobFor(s, id).status !== "running") return;
    s.tx(() => {
      const job = current(e, id);
      localReceipt(s, job, key, clock(), ok);
      if (!ok) transition(s, job, "failed", clock(), "check");
    });
    if (!ok) return;
  }

  // Stage 3: Post-check tree verification and separate L2 worktree.merge proposal.
  await workspace.verifyApplied(scope.base, wp.tree);
  const result = await workspace.review(projects, scope.base);
  if (e.closing) return;
  need(result && result.change.head === wp.baseHead, stale);
  need((await workspace.treeOf(scope.base, result.change.commit)) === wp.tree, stale);
  const after = await workspace.checkpoint(scope.repo, "after");
  if (after) scope.checkpoints = { ...scope.checkpoints, after };
  s.tx(() => {
    current(e, id);
    s.run(
      "UPDATE job_runs SET scope_json=? WHERE job_id=?",
      JSON.stringify({ ...scope, change: result.change }),
      id,
    );
    requestApproval(s, jobFor(s, id), clock(), undefined, {
      kind: "worktree.merge",
      preview: result.preview,
    });
  });
}
