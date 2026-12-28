import { checkEntry } from "./sandbox.ts";
import { assertAction, claimAction, localReceipt, stageSandbox } from "./ledger.ts";
import { requestApproval } from "./approvals.ts";
import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import {
  actionsFor,
  botFor,
  authorized,
  jobFor,
  tier,
  transition,
  type Action,
  type Job,
} from "./domain.ts";
import { protocolUUID, invalid, need, stale } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { Level } from "./policy.ts";
import type { Check } from "./sandbox.ts";
import { runWorkerPatch, verifyApply, type WorkerPatchMeta } from "./workerPatch.ts";
export { verifyApply };
import {
  Worktree,
  projectTarget,
  validateTarget,
  type Base,
  type Change,
  type Checkpoints,
} from "./worktree.ts";

export type CodeScope = {
  checkpoints?: Checkpoints;
  repo: string;
  check: Check;
  base?: Base;
  prepared?: boolean;
  change?: Change;
  effective?: Level;
  workerPatch?: WorkerPatchMeta;
  verificationOf?: string;
};
type Input = { botId: string; key: string; repo: string; check: Check };
export const checkLabels: Record<Check, string> = {
  test: "运行测试 test.mjs",
  build: "构建 build.mjs",
  lint: "静态检查 index.js",
};
export function dispatchCode(e: BotEngine, input: Input) {
  need(e.projects && Object.hasOwn(checkLabels, input.check) && protocolUUID(input.key), invalid);
  need(botFor(e.s, input.botId).autonomy_tier !== "L0_READONLY", invalid);
  validateTarget(input.repo);
  const { s, clock } = e;
  const id = s.tx(() => {
    const previous = s.get<Job>("SELECT * FROM job_runs WHERE idempotency_key=?", input.key);
    if (previous) {
      const p = JSON.parse(previous.scope_json);
      need(
        previous.bot_id === input.botId && p.repo === input.repo && p.check === input.check,
        invalid,
      );
      return previous.job_id;
    }
    const id = e.enqueue({ botId: input.botId, key: input.key, prompt: checkLabels[input.check] });
    const scope: CodeScope = { repo: input.repo, check: input.check };
    s.run(
      "UPDATE job_runs SET workspace_mode='git_worktree',git_branch=?,scope_json=? WHERE job_id=?",
      "sine/" + id,
      JSON.stringify(scope),
      id,
    );
    const job = jobFor(s, id);
    need(tier(s, job) !== "L0_READONLY" && authorized(s, job, e.provider), invalid);
    transition(s, job, "running", clock());
    saveCheckpoint(s, job);
    return id;
  });
  if (!e.active.has(id) && jobFor(s, id).status === "running") e.schedule(id);
  return id;
}
export function currentCodeJob(e: BotEngine, id: string) {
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
export function persistCodeScope(e: BotEngine, id: string, scope: CodeScope) {
  e.s.tx(() => {
    currentCodeJob(e, id);
    e.s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(scope), id);
    saveCheckpoint(e.s, jobFor(e.s, id));
  });
}
export function openCodeWorktree(j: Job, signal: AbortSignal) {
  return new Worktree(j.workspace_path, j.job_id, signal, j.workspace_pin ?? undefined);
}
export async function prepareCodeWorktree(
  e: BotEngine,
  id: string,
  workspace: Worktree,
  scope: CodeScope,
  expectedHead?: string,
) {
  need(e.projects, invalid);
  if (!scope.base) {
    const base = await workspace.plan(e.projects, scope.repo);
    if (expectedHead) need(base.head === expectedHead, stale);
    scope.base = base;
    scope.prepared = false;
    persistCodeScope(e, id, scope);
  }
  if (expectedHead) need(scope.base.repo === scope.repo && scope.base.head === expectedHead, stale);
  if (scope.prepared === false) {
    await workspace.checkout(e.projects, scope.base);
    const before = await workspace.checkpoint(scope.repo, "before");
    scope.checkpoints = before ? { before } : {};
    scope.prepared = true;
    persistCodeScope(e, id, scope);
  }
  return scope.base;
}
export function commitVerifiedAction(
  e: BotEngine,
  snapshot: Job,
  a: Action,
  kind: "worktree.merge" | "worktree.apply",
  after?: (running: Job) => void,
) {
  const { s, provider, clock } = e;
  need(!e.closing, stale);
  s.tx(() => {
    const job = jobFor(s, snapshot.job_id);
    const currentAction = actionsFor(s, snapshot.job_id).find((x) => x.action_id === a.action_id);
    need(
      job.status === "needs_verification" &&
        job.scope_json === snapshot.scope_json &&
        job.workspace_path === snapshot.workspace_path &&
        job.workspace_pin === snapshot.workspace_pin &&
        currentAction?.status === "outcome_unknown" &&
        currentAction.attempt_count === a.attempt_count &&
        currentAction.action_kind === kind &&
        currentAction.ticket_id === a.ticket_id,
      stale,
    );
    const now = clock();
    transition(s, job, "running", now);
    const running = jobFor(s, snapshot.job_id);
    assertAction(s, running, provider, currentAction, kind);
    localReceipt(s, running, currentAction, now);
    after?.(running);
    e.coordinator.settleVerified(jobFor(s, snapshot.job_id), kind);
  });
}
function claim(e: BotEngine, id: string, kind: "sandbox.run" | "worktree.merge", a?: Action) {
  const { s, provider, clock } = e;
  return s.tx(() => {
    const j = currentCodeJob(e, id),
      now = clock();
    const action = a ?? stageSandbox(s, j, now);
    return claimAction(s, jobFor(s, id), provider, action, kind, now);
  });
}

// Resolve the local effect by its approved tree, parent and destination ref.
// If any identity has diverged, keep the human verification card intact.
export async function verifyMerge(e: BotEngine, a: Action, signal: AbortSignal) {
  const { s, provider } = e;
  const j = jobFor(s, a.job_id);
  const scope: CodeScope = JSON.parse(j.scope_json);
  need(
    scope.change &&
      validCheckpoint(s, j) &&
      authorized(s, j, provider) &&
      tier(s, j) !== "L0_READONLY" &&
      j.status === "needs_verification",
    stale,
  );
  const view = openCodeWorktree(j, signal);
  need((await view.inspect(scope.change)) === "merged" && !e.closing, stale);
  commitVerifiedAction(e, j, a, "worktree.merge");
}

export async function runCode(e: BotEngine, id: string, signal: AbortSignal) {
  const { s, clock, projects, sandbox } = e;
  need(projects, invalid);
  let j = jobFor(s, id);
  let a = actionsFor(s, id).at(-1);
  if (a?.status === "executing") {
    if (!e.record(a)) return;
    a = actionsFor(s, id).at(-1);
  }
  if (a?.status === "outcome_unknown") {
    if (a.action_kind !== "worktree.merge") return;
    await verifyMerge(e, a, signal);
    if (jobFor(s, id).status === "running") return e.finishJob(jobFor(s, id));
    return;
  }
  if (j.status !== "running") return;
  j = currentCodeJob(e, id);
  const scope: CodeScope = JSON.parse(j.scope_json);
  if (scope.workerPatch) return runWorkerPatch(e, id, signal);
  const cwd = j.workspace_path;
  const workspace = openCodeWorktree(j, signal);
  if (a?.action_kind === "worktree.merge") {
    need(scope.change, invalid);
    if (a.status !== "confirmed_success") {
      const key = claim(e, id, "worktree.merge", a);
      await workspace.merge(scope.change);
      s.tx(() => localReceipt(s, currentCodeJob(e, id), key, clock()));
    }
    return e.finishJob(currentCodeJob(e, id));
  }
  const base = await prepareCodeWorktree(e, id, workspace, scope);
  if (a?.status !== "confirmed_success") {
    await workspace.pristine(base);
    const ready = (a || tier(s, j) === "L1B_SANDBOX_EXEC") && (await sandbox.available(cwd, id));
    if (e.closing) return;
    if (!ready) {
      if (a) {
        e.block(id);
        return;
      }
      s.tx(() =>
        requestApproval(s, currentCodeJob(e, id), clock(), undefined, {
          kind: "sandbox.run",
          preview: projectTarget(base) + " · " + checkLabels[scope.check],
        }),
      );
      return;
    }
    checkEntry(cwd, scope.check);
    const key = claim(e, id, "sandbox.run", a);
    const ok = await sandbox.run(cwd, id, scope.check);
    if (e.closing || jobFor(s, id).status !== "running") return;
    s.tx(() => {
      const job = currentCodeJob(e, id);
      localReceipt(s, job, key, clock(), ok);
      if (!ok) transition(s, job, "failed", clock(), "check");
    });
    if (!ok) return;
  }
  const result = await workspace.review(projects, base);
  if (e.closing) return;
  const after = await workspace.checkpoint(scope.repo, "after");
  if (after) scope.checkpoints = { ...scope.checkpoints, after };
  if (!result) {
    persistCodeScope(e, id, scope);
    return e.finishJob(currentCodeJob(e, id));
  }
  s.tx(() => {
    currentCodeJob(e, id);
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
