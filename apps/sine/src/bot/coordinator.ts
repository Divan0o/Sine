import { ProjectHold, isProjectHold, charCount, reviewBudget } from "./projectEvidence.ts";
import { requestApproval } from "./approvals.ts";
import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import { actionsFor, botFor, delegable, jobFor, tier, transition, type Job } from "./domain.ts";
import { offerStep } from "./forms.ts";
import {
  digestLabel,
  exact,
  hash,
  invalid,
  need,
  protocolUUID,
  stale,
  strictObject,
  text,
} from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import { previewPatchAsync, validatePatch } from "./patchPreview.ts";
import { fitsBudget, intersectTier, usedBudget } from "./policy.ts";
import {
  authorBody,
  cost,
  materials,
  parsePlan,
  planningPrompt,
  spec,
  teamReady,
  type Team,
} from "./projectPlan.ts";
import {
  evaluate,
  releaseDigest,
  findings,
  freeze,
  planFor,
  product,
  project,
  projectReady,
  candidateCode,
  reviewInput,
  steps,
  type Run,
  type Step,
} from "./projectReview.ts";
import { extractPatch } from "./workerPatch.ts";
import { repositoryIdentity } from "./worktree.ts";
import { checkLabels, openCodeWorktree, type CodeScope } from "./codeJob.ts";

const terminal = ["completed", "failed", "cancelled"];
const finished = (state: string) => terminal.includes(state);
const stateNames: Record<string, string> = {
  planning: "待规划",
  confirming: "待确认分工",
  working: "并行开发",
  integrating: "隔离集成",
  reviewing: "独立评审",
  changes: "待整改",
  merge: "待合并",
  reissue: "合并票过期",
  attention: "需要处理",
  completed: "已交付",
  cancelled: "已取消",
  failed: "已停止",
};
const digest = (value: unknown) => hash(JSON.stringify(value));
const team = (r: Run): Team => JSON.parse(r.config);
const authors = (rows: Step[]) => rows.filter((a) => ["A", "B", "C"].includes(a.role));
const hasUnknown = (e: BotEngine, root: string) =>
  !!e.s.get(
    "SELECT 1 FROM job_runs j JOIN action_executions a USING(job_id) WHERE j.root_job_id=? AND a.status='outcome_unknown'",
    root,
  );

function startSignature(key: string, t: Team, expected?: string) {
  return digest([key, t.botId, t.goal, t.workers, t.reviewerId, t.repo, t.check, t.auto, expected]);
}

export type ProjectPreview = ReturnType<typeof cost> & {
  pin: string;
  branch: string;
  baseLabel: string;
  bytes: number;
};
const projectFields = new Set([
  "key",
  "botId",
  "goal",
  "workers",
  "reviewerId",
  "repo",
  "check",
  "auto",
  "previewOnly",
  "expected",
]);

function retryEligibility(e: BotEngine, r: Run, t: Team, rows: Step[]) {
  const jobs = rows.map((row) => (row.job ? jobFor(e.s, row.job) : undefined));
  const expired = rows.filter((_, i) => jobs[i]?.status === "expired");
  const reviewing = expired.some((x) => x.role === "V");
  const reserved =
    rows.filter((x) => !x.job && x.state !== "reused").length + (reviewing ? 0 : t.repo ? 2 : 1);
  const reason = !expired.length
    ? ""
    : expired.some((x) => x.role === "R" || x.role === "I" || actionsFor(e.s, x.job!).length) ||
        jobs.some(
          (j) =>
            j &&
            (["failed", "cancelled"].includes(j.status) ||
              (j.status === "blocked" && j.error_code !== "project_wait")),
        )
      ? "已有执行记录或其他步骤受阻，请核对项目后重新规划。"
      : !fitsBudget(1, usedBudget(e.s, r.root), t.limit, reserved + expired.length)
        ? "重试预算不足，含后续步骤还需 " +
          (reserved + expired.length) +
          " 个子任务，剩余 " +
          (t.limit - usedBudget(e.s, r.root)) +
          " 个。"
        : "";
  return { expired, reviewing, reason };
}
type Slot = { worker: string; root: string };
export class Coordinator {
  readonly e: BotEngine;
  readonly pending = new Map<string, Promise<void>>();
  private dirty = new Set<string>();
  private controllers = new Map<string, AbortController>();
  // FIFO metadata only. Never retain prompts or patches for waiting work.
  private waiting = new Map<string, Slot>();
  private busy = new Map<string, Slot>();
  constructor(e: BotEngine) {
    this.e = e;
  }
  close() {
    for (const c of this.controllers.values()) c.abort();
    this.dirty.clear();
    this.waiting.clear();
    this.busy.clear();
  }
  private change(root: string, state: string, issue = "") {
    const e = this.e,
      now = e.clock();
    need(
      e.s.run(
        "UPDATE project_runs SET state=?,issue=?,revision=revision+1,updated=? WHERE root=?",
        state,
        issue,
        now,
        root,
      ) === 1,
      stale,
    );
    e.s.event("workbench", root, state, now);
  }
  private remember(root: string, revision: number, choice: string, key: string, signature: string) {
    this.e.s.run(
      "INSERT INTO project_decisions VALUES(?,?,?,?,?,?)",
      key,
      root,
      revision,
      choice,
      signature,
      this.e.clock(),
    );
  }
  private replay(key: string, signature: string) {
    const old = this.e.s.get<{ root: string; digest: string }>(
      "SELECT root,digest FROM project_decisions WHERE key=?",
      key,
    );
    if (old) need(old.digest === signature, invalid);
    return old?.root;
  }
  // No database writes, tickets or model calls during preview. Only the
  // fingerprint and bounded display fields cross the local RPC boundary.
  async request(input: unknown, signal: AbortSignal) {
    const { previewOnly, expected, ...body } = strictObject(input, projectFields);
    if (previewOnly === true) {
      need(expected === undefined, invalid);
      const { key, team: t } = spec(this.e, body);
      // A lost acknowledgement must be reconciled before any new preflight,
      // even if the repository moved since the creation transaction.
      const previous = this.e.s.get<{ root: string; config: string }>(
        "SELECT p.root,p.config FROM project_decisions d JOIN project_runs p ON d.root=p.root WHERE d.key=? AND d.choice='start'",
        key,
      );
      if (previous) {
        const pin = digest(JSON.parse(previous.config));
        need(this.replay(key, startSignature(key, t, pin)) === previous.root, invalid);
        return previous.root;
      }
      const material = await materials(this.e, t, signal, true);
      need(!signal.aborted && !this.e.closing, stale);
      teamReady(this.e, t);
      planningPrompt(t);
      return {
        ...cost(t),
        pin: digest(t),
        branch: t.branch,
        baseLabel: t.base ? digestLabel(t.base) : "",
        bytes: Object.values(material).reduce((sum, m) => sum + Buffer.byteLength(m), 0),
      } satisfies ProjectPreview;
    }
    need(
      previewOnly === undefined && typeof expected === "string" && /^[a-f0-9]{64}$/u.test(expected),
      invalid,
    );
    return this.start(body, signal, expected);
  }
  async start(input: unknown, signal: AbortSignal, expected?: string) {
    const e = this.e,
      { s } = e;
    const { key, team: t } = spec(e, input);
    const signature = startSignature(key, t, expected);
    const prior = this.replay(key, signature);
    if (prior) return prior;
    need(cost(t).first <= t.limit, invalid);
    await materials(e, t, signal, true);
    need(expected === undefined || digest(t) === expected, stale);
    need(!e.closing && !signal.aborted, stale);
    return s.tx(() => {
      const old = this.replay(key, signature);
      if (old) return old;
      teamReady(e, t);
      need(
        s.get<{ n: number }>(
          "SELECT count(*) n FROM project_runs WHERE state NOT IN ('completed','failed','cancelled')",
        )!.n < 16,
        invalid,
      );
      const root = e.enqueue({ botId: t.botId, key: "project:" + key, prompt: planningPrompt(t) });
      s.run(
        "UPDATE job_runs SET scope_json=? WHERE job_id=?",
        JSON.stringify({ project: "R", config: digest(t) }),
        root,
      );
      s.run(
        "INSERT INTO project_runs(root,state,config,updated) VALUES(?,'planning',?,?)",
        root,
        JSON.stringify(t),
        e.clock(),
      );
      s.run(
        "INSERT INTO project_steps(root,round,role,bot,job,state) VALUES(?,1,'R',?,?,'active')",
        root,
        t.botId,
        root,
      );
      this.remember(root, 0, "start", key, signature);
      s.afterCommit(() => e.begin(root));
      return root;
    });
  }
  private offer(r: Run, t: Team, material: Record<string, string>, roles: string[]) {
    const { s } = this.e;
    const plan = planFor(s, r);
    const prior = findings(s, r, r.round - 1).filter((f) => f.severity !== "pass");
    const history = prior.reduce((total, f) => total + f.issue.length + f.finding.length + 2, 0);
    const allowance = reviewBudget(t, plan, history).reviewChars;
    if (!allowance)
      throw new ProjectHold({ message: "整改历史已用尽评审空间，请缩小分工后重新规划。" });
    this.change(r.root, "working");
    for (const w of t.workers) {
      if (!roles.includes(w.alias)) continue;
      const m = material[w.alias] ?? "";
      const fix = prior.find((f) => f.owner === w.alias)?.finding ?? "";
      const body = authorBody(t, plan, w.alias, m, fix, allowance);
      offerStep(
        this.e,
        r,
        w.alias,
        w.botId,
        body,
        t.auto,
        t.repo
          ? {
              material: m,
              binding: {
                selection: { repo: t.repo, base: t.base, allowed: w.files },
                digest: hash(m),
              },
            }
          : undefined,
      );
    }
  }
  async decide(op: "plan" | "resolve" | "state", input: unknown, signal: AbortSignal) {
    const { root, key, revision, choice } = exact(input, "root", "key", "revision", "choice");
    need(
      protocolUUID(root) &&
        protocolUUID(key) &&
        typeof revision === "number" &&
        Number.isSafeInteger(revision) &&
        typeof choice === "string",
      invalid,
    );
    need(
      (op === "plan"
        ? ["confirm"]
        : op === "state"
          ? ["pause", "resume", "cancel"]
          : ["repair", "reissue", "retry", "release"]
      ).includes(choice),
      invalid,
    );
    const e = this.e,
      { s } = e,
      signature = digest([op, root, key, revision, choice]);
    if (this.replay(key, signature)) return root;
    const r = project(s, root),
      t = team(r);
    need(revision === r.revision && (!finished(r.state) || choice === "release"), stale);
    const material = ["confirm", "repair", "retry"].includes(choice)
      ? await materials(e, t, signal)
      : {};
    if (choice === "reissue") {
      const i = steps(s, r).find((x) => x.role === "I");
      need(i?.job && r.state === "reissue", stale);
      const j = jobFor(s, i.job),
        scope: CodeScope = JSON.parse(j.scope_json);
      const target = await e.projects?.resolve(t.repo, signal);
      need(
        target?.branch === t.branch &&
          target.head === t.base &&
          repositoryIdentity(t.repo) === t.identity &&
          scope.change,
        stale,
      );
      const wt = openCodeWorktree(j, signal);
      need(
        (await wt.inspect(scope.change)) === "base" &&
          (await wt.treeOf(scope.change, scope.change.commit)) === i.candidate,
        stale,
      );
    }
    need(!signal.aborted && !e.closing, stale);
    try {
      return s.tx(() => {
        if (this.replay(key, signature)) return root;
        need(project(s, root).revision === revision, stale);
        this.remember(root, revision, choice, key, signature);
        if (choice === "cancel") this.stop(root, "cancelled");
        else if (choice === "release") {
          need(finished(r.state) && !hasUnknown(e, root), stale);
          for (const { job_id } of s.all<Job>(
            "SELECT job_id FROM job_runs WHERE root_job_id=? AND workspace_mode='git_worktree' AND workspace_release='retained'",
            root,
          )) {
            s.run("UPDATE job_runs SET workspace_release=NULL WHERE job_id=?", job_id);
            s.afterCommit(() => e.cleanup.enqueue(e, job_id));
          }
          this.change(root, r.state, r.issue);
        } else if (choice === "pause" || choice === "resume") {
          const pause = choice === "pause";
          need(pause !== !!r.paused, stale);
          if (!pause) projectReady(s, { ...r, paused: 0 }, e.provider);
          s.run("UPDATE project_runs SET paused=? WHERE root=?", +pause, root);
          this.change(root, r.state, r.issue);
          s.afterCommit(() => {
            if (pause) this.controllers.get(root)?.abort();
            else this.resume(root);
          });
        } else {
          projectReady(s, r, e.provider);
          need(!hasUnknown(e, root), stale);
          if (choice === "confirm") {
            need(r.state === "confirming" && cost(t).first <= t.limit, stale);
            this.offer(
              r,
              t,
              material,
              t.workers.map((w) => w.alias),
            );
          } else if (choice === "reissue") this.releaseCandidate(r);
          else if (choice === "repair") {
            need(r.state === "changes" && r.round === 1, stale);
            this.repair(r, t, material);
          } else {
            need(r.state === "attention", stale);
            this.retry(r, t, material);
          }
        }
        return root;
      });
    } catch (error) {
      if (!isProjectHold(error)) throw error;
      // The offer transaction, including partial teams and tickets, rolled
      // back. Expose its bounded reason only for the same project revision.
      return s.tx(() => {
        need(project(s, root).revision === revision, stale);
        this.remember(root, revision, choice, key, signature);
        this.change(root, "attention", error.message);
        return root;
      });
    }
  }
  private retry(r: Run, t: Team, material: Record<string, string>) {
    const { s } = this.e;
    const rows = steps(s, r);
    const { expired, reviewing, reason } = retryEligibility(this.e, r, t, rows);
    need(expired.length && !reason, stale);
    for (const x of expired)
      s.run("UPDATE project_steps SET state='superseded' WHERE job=?", x.job!);
    if (reviewing)
      this.review(
        r,
        t,
        authors(rows),
        rows.find((a) => a.role === "I"),
        true,
      );
    else
      this.offer(
        r,
        t,
        material,
        expired.map((x) => x.role),
      );
  }
  private repair(r: Run, t: Team, material: Record<string, string>) {
    const { s } = this.e;
    const issues = findings(s, r).filter((f) => f.severity !== "pass");
    need(
      issues.length > 0 && issues.every((f) => ["P1", "P2", "uncertain"].includes(f.severity)),
      stale,
    );
    const roles = issues.some((f) => f.severity === "uncertain")
      ? t.workers.map((w) => w.alias)
      : issues.map((f) => f.owner);
    need(fitsBudget(1, usedBudget(s, r.root), t.limit, roles.length + (t.repo ? 2 : 1)), invalid);
    const rows = steps(s, r);
    const i = rows.find((x) => x.role === "I");
    if (i?.job) this.e.stop(i.job, this.e.clock());
    s.run("UPDATE project_runs SET round=2 WHERE root=?", r.root);
    for (const a of authors(rows)) {
      if (roles.includes(a.role)) continue;
      need(a.job, stale);
      freeze(s, { ...r, round: 2 }, "reuse", a.job);
      s.run(
        "INSERT INTO project_steps(root,round,role,bot,state,candidate) VALUES(?,2,?,?,'reused',?)",
        r.root,
        a.role,
        a.bot,
        a.job,
      );
    }
    this.offer({ ...r, round: 2 }, t, material, roles);
  }
  stop(root: string, state: "failed" | "cancelled") {
    const e = this.e,
      { s } = e;
    if (finished(project(s, root).state)) return;
    s.run("UPDATE project_runs SET paused=0 WHERE root=?", root);
    this.change(root, state);
    s.afterCommit(() => this.controllers.get(root)?.abort());
    const j = jobFor(s, root);
    if (["running", "queued", "blocked", "needs_approval"].includes(j.status))
      e.stop(root, e.clock());
    else e.stopDescendants(root, e.clock());
  }
  // Called inside the receipt transaction. Revocation ends dispatch authority,
  // not the responsibility to reconcile an already applied Git effect.
  settleVerified(j: Job, kind: "worktree.apply" | "worktree.merge") {
    if (JSON.parse(j.scope_json).project !== "I") return;
    const { s } = this.e,
      r = project(s, j.root_job_id);
    if (!finished(r.state)) return;
    if (kind === "worktree.merge") {
      this.e.finish(j);
      s.run("UPDATE project_runs SET paused=0 WHERE root=?", r.root);
      this.change(r.root, "completed", "停止项目后核实合并已生效。目标提交已记录在集成任务中。");
    } else {
      this.e.stop(j.job_id, this.e.clock());
      this.change(r.root, r.state, "已核实补丁仅应用于隔离工作树，已停止后续检查与合并。");
    }
  }
  revoke(id: string) {
    const { s } = this.e;
    for (const r of s.all<Run>(
      "SELECT root FROM project_runs WHERE state NOT IN ('completed','failed','cancelled') AND EXISTS (SELECT 1 FROM json_each(config,'$.pins') p WHERE p.key=?)",
      id,
    ))
      this.stop(r.root, "failed");
  }
  mark(j: Job) {
    const { s } = this.e;
    if (!JSON.parse(j.scope_json).project) return;
    this.waiting.delete(j.job_id);
    if (!finished(project(s, j.root_job_id).state)) {
      s.run(
        "UPDATE project_runs SET revision=revision+1,updated=? WHERE root=?",
        this.e.clock(),
        j.root_job_id,
      );
      s.afterCommit(() => this.wake(j.root_job_id));
    }
  }
  park(j: Job, preview: string, tree: string) {
    const { s } = this.e;
    need(validCheckpoint(s, j) && j.status === "running", stale);
    need(
      s.run(
        "UPDATE project_steps SET state='parked',preview=?,candidate=? WHERE job=? AND role='I'",
        preview,
        tree,
        j.job_id,
      ) === 1,
      stale,
    );
    transition(s, j, "blocked", this.e.clock(), "project_wait");
  }
  expire(j: Job) {
    const { s } = this.e;
    if (JSON.parse(j.scope_json).project !== "I" || project(s, j.root_job_id).state !== "merge")
      return false;
    need(!actionsFor(s, j.job_id).some((a) => a.action_kind === "worktree.merge"), stale);
    transition(s, j, "blocked", this.e.clock(), "project_wait");
    this.change(j.root_job_id, "reissue");
    return true;
  }
  private releaseCandidate(r: Run) {
    const e = this.e,
      { s } = e;
    const step = steps(s, r).find((a) => a.role === "I");
    need(step?.job && step.preview, stale);
    const j = jobFor(s, step.job);
    need(j.status === "blocked" && j.error_code === "project_wait" && validCheckpoint(s, j), stale);
    const scope = JSON.parse(j.scope_json);
    const receipt = releaseDigest(s, r, step);
    need(!scope.releaseDigest || receipt === scope.releaseDigest, stale);
    scope.releaseDigest = receipt;
    s.run("UPDATE job_runs SET scope_json=? WHERE job_id=?", JSON.stringify(scope), j.job_id);
    saveCheckpoint(s, jobFor(s, j.job_id));
    s.run("UPDATE project_steps SET state='approved_review' WHERE job=?", j.job_id);
    this.change(r.root, "merge");
    transition(s, jobFor(s, j.job_id), "running", e.clock());
    const t = team(r);
    const summary = [
      "第 " + r.round + " 轮 · " + t.branch + " · 基线 " + digestLabel(t.base),
      checkLabels[t.check] + " · 退出码 0 · 受检树 " + digestLabel(step.candidate!),
      "独立评审通过 " + t.workers.length + " 项 · 未做独立复跑 · 交付摘要 " + digestLabel(receipt),
      ...findings(s, r).map((f) => f.finding),
    ].join("\n");
    requestApproval(s, jobFor(s, j.job_id), e.clock(), undefined, {
      kind: "worktree.merge",
      preview: text(summary + "\n\n" + step.preview, 65536, true),
    });
  }

  private review(r: Run, t: Team, selected: Step[], candidate?: Step, retry = false) {
    const { s } = this.e;
    const list = selected.map((a) => (a.state === "reused" ? { ...a, job: a.candidate } : a));
    const { prompt } = reviewInput(s, r, t, list, candidateCode(s, candidate));
    if (!retry) {
      if (candidate) freeze(s, r, "V", candidate.job!);
      else for (const a of list) freeze(s, r, "V", a.job!);
    }
    this.change(r.root, "reviewing");
    offerStep(this.e, r, "V", t.reviewerId, prompt, t.auto);
  }
  private async integrate(r: Run, t: Team, selected: Step[], signal: AbortSignal) {
    const e = this.e,
      { s } = e;
    const patches = selected.map((a, i) => {
      const src = jobFor(s, a.job!);
      need(tier(s, src) !== "L0_READONLY" && validCheckpoint(s, src), stale);
      const patch = extractPatch(product(s, a.job!));
      need(
        !/^(?:new file mode|deleted file mode|rename |old mode|new mode)/mu.test(patch),
        invalid,
      );
      need(t.workers[i]?.alias === a.role, stale);
      // Bind each author's paths before the combined, mode-verified Git
      // preflight. Author partitions are disjoint by construction.
      validatePatch(patch, new Set(t.workers[i]!.files));
      return patch;
    });
    const patch = patches.join("");
    need(Buffer.byteLength(patch) <= 60000, invalid);

    await materials(e, t, signal);
    const allowed = t.workers.flatMap((w) => w.files).sort();
    const pre = await previewPatchAsync(signal, t.repo, t.base, patch, allowed, true);
    reviewInput(s, r, t, selected, { tree: pre.tree, patch: pre.diff });
    need(!signal.aborted && !e.closing && repositoryIdentity(t.repo) === t.identity, stale);
    s.tx(() => {
      if (project(s, r.root).revision !== r.revision) return;
      projectReady(s, r, e.provider);
      need(fitsBudget(1, usedBudget(s, r.root), t.limit, 2), invalid);
      let effective = delegable(tier(s, jobFor(s, r.root)));
      for (const [i, a] of selected.entries()) {
        need(extractPatch(product(s, a.job!)) === patches[i], stale);
        freeze(s, r, "I", a.job!);
        effective = intersectTier(effective, delegable(tier(s, jobFor(s, a.job!))));
      }
      need(effective !== "L0_READONLY", invalid);
      const bot = selected[0]!.bot;
      const id = e.enqueue(
        { botId: bot, key: "integration:" + r.root + ":" + r.round, prompt: checkLabels[t.check] },
        null,
        "handoff",
      );
      const scope = {
        project: "I",
        effective,
        repo: t.repo,
        check: t.check,
        base: { repo: t.repo, branch: t.branch, head: t.base, identity: t.identity },
        prepared: false,
        workerPatch: {
          sourceJobId: r.root,
          allowed,
          baseHead: t.base,
          tree: pre.tree,
          patchHash: hash(pre.diff),
          repoDigest: pre.digest,
          paths: pre.paths,
          patch: pre.diff,
        },
      };
      s.run(
        "UPDATE job_runs SET parent_job_id=?,root_job_id=?,depth=1,workspace_mode='git_worktree',git_branch=?,scope_json=? WHERE job_id=?",
        r.root,
        r.root,
        "sine/" + id,
        JSON.stringify(scope),
        id,
      );
      s.run(
        "INSERT INTO project_steps(root,round,role,bot,job,state) VALUES(?,?,'I',?,?,'active')",
        r.root,
        r.round,
        bot,
        id,
      );
      this.change(r.root, "integrating");
      transition(s, jobFor(s, id), "running", e.clock());
      saveCheckpoint(s, jobFor(s, id));
      s.afterCommit(() => e.schedule(id));
    });
  }
  private async advance(root: string, signal: AbortSignal) {
    const e = this.e,
      { s } = e;
    const r = project(s, root);
    if (finished(r.state) || r.paused) return;
    const t = team(r);
    if (Object.keys(t.pins).some((id) => botFor(s, id).status === "paused")) return;
    try {
      projectReady(s, r, e.provider);
    } catch {
      s.tx(() => this.stop(root, "failed"));
      return;
    }
    const rows = steps(s, r);
    if (hasUnknown(e, root)) return;
    const waiting = rows.some(
      (v) =>
        v.delivery &&
        !v.job &&
        s.get("SELECT 1 FROM form_deliveries WHERE id=? AND state!='pending'", v.delivery),
    );
    const states = rows.filter((a) => a.job).map((v) => jobFor(s, v.job!));
    if (waiting || states.some((j) => ["failed", "cancelled"].includes(j.status))) {
      s.tx(() => this.stop(root, "failed"));
      return;
    }
    if (["confirming", "attention", "reissue"].includes(r.state)) return;
    if (
      states.some(
        (j) =>
          j.status === "expired" || (j.status === "blocked" && j.error_code !== "project_wait"),
      )
    ) {
      s.tx(() => this.change(root, "attention", "审批已过期或执行条件已变化，请核对后处理。"));
      return;
    }
    const done = (a: Step | undefined) => a?.job && jobFor(s, a.job).status === "completed";
    if (r.state === "planning" && jobFor(s, root).status === "completed") {
      const body = JSON.stringify(parsePlan(t, product(s, root)));
      s.tx(() => {
        s.run("INSERT INTO project_plans VALUES(?,1,?,?)", root, body, hash(r.config + body));
        freeze(s, r, "plan", root);
        this.change(root, "confirming");
      });
      return;
    }
    const selected = authors(rows).map((a) =>
      a.state === "reused" ? { ...a, job: a.candidate } : a,
    );
    const candidate = rows.find((v) => v.role === "I"),
      reviewer = rows.find((v) => v.role === "V");
    if (r.state === "working" && selected.length === t.workers.length && selected.every(done)) {
      if (t.repo) await this.integrate(r, t, selected, signal);
      else s.tx(() => this.review(r, t, selected));
    } else if (r.state === "integrating" && candidate?.state === "parked") {
      s.tx(() => this.review(r, t, selected, candidate));
    } else if (r.state === "reviewing" && reviewer && done(reviewer)) {
      const result = evaluate(s, r, reviewer.job!, selected, candidate);
      const issues = result.filter((v) => v.severity !== "pass");
      if (!issues.length && t.repo) {
        need(candidate?.job, stale);
        const j = jobFor(s, candidate.job),
          scope: CodeScope = JSON.parse(j.scope_json);
        need(scope.change, stale);
        try {
          const wt = openCodeWorktree(j, signal);
          need(
            (await wt.inspect(scope.change)) === "base" &&
              (await wt.treeOf(scope.change, scope.change.commit)) === candidate.candidate,
            stale,
          );
        } catch {
          throw new ProjectHold({
            message: "目标分支、基线或受检树已变化。原交付资格已失效，请取消后重新规划并重新检查。",
          });
        }
        if (signal.aborted || e.closing || project(s, root).revision !== r.revision) return;
      }
      s.tx(() => {
        projectReady(s, r, e.provider);
        freeze(s, r, "release", reviewer.job!);
        for (const v of result)
          s.run(
            "INSERT INTO project_findings VALUES(?,?,?,?,?,?,?)",
            root,
            r.round,
            v.issue,
            v.owner,
            v.severity,
            v.finding,
            reviewer.job!,
          );
        if (!issues.length) {
          if (t.repo) this.releaseCandidate(r);
          else this.change(root, "completed");
        } else {
          const ready =
            r.round === 1 &&
            issues.every((v) => v.severity === "P1") &&
            fitsBudget(1, usedBudget(s, root), t.limit, issues.length + (t.repo ? 2 : 1));
          const spent = usedBudget(s, root);
          const full = issues.some((v) => v.severity === "uncertain");
          const required = (full ? t.workers.length : issues.length) + (t.repo ? 2 : 1);
          const issue =
            r.round > 1
              ? "已到整改上限，请结束项目并核对未解决的问题。"
              : spent + required > t.limit
                ? "整改还需 " +
                  required +
                  " 个子任务，剩余额度 " +
                  (t.limit - spent) +
                  "，已停止推进。"
                : full
                  ? "责任或影响范围未确认。申请整改将重做全部分工，并重新评审。"
                  : ready
                    ? ""
                    : "需人工确认整改，完成后将重新评审。";
          this.change(root, "changes", issue);
          if (ready && t.auto) s.afterCommit(() => this.wake(root));
        }
      });
    } else if (r.state === "changes" && t.auto && !r.issue && r.round === 1) {
      const m = await materials(e, t, signal);
      need(!signal.aborted && !e.closing, stale);
      s.tx(() => {
        if (project(s, root).revision !== r.revision) return;
        projectReady(s, r, e.provider);
        this.repair(r, t, m);
      });
    } else if (r.state === "merge" && done(candidate)) {
      const a = actionsFor(s, candidate!.job!).at(-1);
      need(a?.action_kind === "worktree.merge" && a.status === "confirmed_success", stale);
      s.tx(() => this.change(root, "completed"));
    }
  }
  wake(root: string) {
    if (this.e.closing) return;
    this.dirty.add(root);
    if (this.pending.has(root)) return;
    const c = new AbortController();
    this.controllers.set(root, c);
    const task = Promise.resolve()
      .then(async () => {
        while (!this.e.closing && !c.signal.aborted && this.dirty.delete(root)) {
          try {
            await this.advance(root, c.signal);
          } catch (error) {
            if (!this.e.closing && !c.signal.aborted) {
              const { s } = this.e;
              s.tx(() => {
                const r = project(s, root);
                if (!finished(r.state) && !r.paused)
                  this.change(
                    root,
                    "attention",
                    isProjectHold(error)
                      ? error.message
                      : "产物、材料或验收证据未通过校验，已暂停推进。",
                  );
              });
            }
          }
        }
      })
      .finally(() => {
        this.controllers.delete(root);
        this.pending.delete(root);
        if (this.dirty.has(root) && !this.e.closing) this.wake(root);
      });
    this.pending.set(root, task);
  }
  recover() {
    for (const { root } of this.e.s.all<Run>(
      "SELECT root FROM project_runs WHERE state NOT IN ('completed','failed','cancelled')",
    ))
      this.wake(root);
  }
  resume(root: string) {
    this.wake(root);
    for (const j of this.e.s.all<Job>(
      "SELECT * FROM job_runs WHERE root_job_id=? AND status IN ('running','queued')",
      root,
    )) {
      if (j.status === "queued") this.e.begin(j.job_id);
      else this.e.schedule(j.job_id);
    }
  }
  paused(j: Job) {
    if (!JSON.parse(j.scope_json).project) return false;
    const r = project(this.e.s, j.root_job_id);
    return (
      !!r.paused || Object.keys(team(r).pins).some((id) => botFor(this.e.s, id).status === "paused")
    );
  }
  private fits(slot: Slot) {
    let global = 0,
      project = 0;
    for (const live of this.busy.values()) {
      if (live.worker === slot.worker) return false;
      if (live.root) {
        global++;
        if (live.root === slot.root) project++;
      }
    }
    return !slot.root || (global < 4 && project < 2);
  }
  acquire(j: Job) {
    if (j.status !== "running") return true;
    const isProject = !!JSON.parse(j.scope_json).project;
    if (isProject && this.paused(j)) return false;
    if (
      j.workspace_mode === "git_worktree" ||
      (!isProject && botFor(this.e.s, j.bot_id).role !== "worker")
    )
      return true;
    if (this.busy.has(j.job_id)) return true;
    const slot = { worker: j.bot_id, root: isProject ? j.root_job_id : "" };
    if (!this.fits(slot)) {
      this.waiting.set(j.job_id, slot);
      return false;
    }
    this.waiting.delete(j.job_id);
    this.busy.set(j.job_id, slot);
    return true;
  }
  free(id: string) {
    const released = this.busy.delete(id);
    if (this.e.closing || (!released && !this.waiting.has(id))) return;
    // Reserve before scheduling. Only the next eligible jobs wake up, even
    // when two slots free in the same microtask turn.
    for (const [key, slot] of this.waiting) {
      if (this.e.active.has(key) || !this.fits(slot)) continue;
      this.waiting.delete(key);
      const j = jobFor(this.e.s, key);
      if (j.status !== "running" || this.paused(j)) continue;
      this.busy.set(key, slot);
      this.e.schedule(key);
    }
  }
}

export function projectSummaries(e: BotEngine) {
  const { s } = e;
  return s
    .all<{
      id: string;
      state: string;
      revision: number;
      round: number;
      held: number;
      waiting: number;
      goal: string;
      used: number;
      budget: number;
    }>(
      `SELECT root id,state,revision,round,paused held,substr(json_extract(config,'$.goal'),1,72) goal,
   (SELECT count(*) FROM project_steps s JOIN form_deliveries d ON d.id=s.delivery WHERE s.root=p.root AND s.round=p.round AND d.state='pending') waiting,
   (SELECT count(*) FROM job_runs WHERE root_job_id=p.root AND parent_job_id IS NOT NULL) used,
   json_extract(config,'$.limit') budget FROM project_runs p ORDER BY state IN ('completed','cancelled','failed'),updated DESC,rowid DESC LIMIT 32`,
    )
    .map(({ held, ...v }) => ({ ...v, paused: !!held, stage: stateNames[v.state] ?? "需要核对" }));
}
export function projectDetail(e: BotEngine, root: string) {
  const { s } = e;
  need(protocolUUID(root), invalid);
  const r = project(s, root),
    t = team(r);
  const p = s.get<{ body: string }>("SELECT body FROM project_plans WHERE root=?", root);
  const plan = p ? planFor(s, r) : undefined;
  const space = reviewBudget(t, plan);
  const lines = [
    t.goal,
    "评审固定预留 " +
      charCount(space.reviewFixed) +
      "，首轮每人建议上限 " +
      charCount(space.reviewChars) +
      " UTF-16 单位，含标记。整改历史最多预留 " +
      charCount(space.reviewReserve) +
      "，按实际问题重新分配。",
    t.repo ? "代码协作 · " + t.branch + " · " + checkLabels[t.check] : "文本项目",
    "总控 · " + botFor(s, t.botId).display_name,
    "独立评审 · " + botFor(s, t.reviewerId).display_name,
    ...t.workers.map((w, i) => {
      const item = plan?.steps[i];
      return [
        w.alias + " · " + botFor(s, w.botId).display_name,
        w.files.join("、"),
        item?.task,
        item?.acceptance && "验收 AC-" + w.alias + " · " + item.acceptance,
      ]
        .filter(Boolean)
        .join("\n");
    }),
  ];
  const rows = s.all<{
    id: string;
    role: string;
    round: number;
    attempt: number;
    botId: string;
    status: string;
    delivery: string | null;
    edgeId: string | null;
    cardId: string | null;
    job: string | null;
    retained: number;
  }>(
    `SELECT coalesce(v.job,v.delivery,v.candidate) id,v.role,v.round,v.attempt,v.bot botId,
 CASE WHEN v.state IN ('reused','superseded') THEN v.state WHEN j.error_code='project_wait' THEN 'waiting_review' ELSE coalesce(j.status,d.state,v.state) END status,
 CASE WHEN d.state='pending' THEN d.id END delivery,coalesce(v.job,v.candidate) job,
 v.edge edgeId,coalesce(d.target_id,ce.target_id) cardId,
 CASE WHEN j.workspace_mode='git_worktree' AND j.workspace_release='retained' THEN 1 ELSE 0 END retained
 FROM project_steps v LEFT JOIN job_runs j ON j.job_id=v.job LEFT JOIN form_deliveries d ON d.id=v.delivery
 LEFT JOIN card_edges ce ON ce.edge_id=v.edge WHERE v.root=?
 ORDER BY v.round DESC, v.state='superseded', v.rowid LIMIT 20`,
    root,
  );
  const notes = s.all<{
    round: number;
    issue: string;
    owner: string;
    severity: string;
    finding: string;
  }>(
    "SELECT round,issue,owner,severity,finding FROM project_findings WHERE root=? ORDER BY round,owner LIMIT 20",
    root,
  );
  const current = steps(s, r);
  const selected = authors(current).filter((a) => a.job || a.state === "reused");
  const retry = r.state === "attention" ? retryEligibility(e, r, t, current) : undefined;
  const missing = !!retry?.expired.length && !retry.reason;
  const open = findings(s, r).filter((v) => v.severity !== "pass");
  const redo = open.some((v) => v.severity === "uncertain") ? t.workers.length : open.length;
  const ready =
    r.round === 1 &&
    redo > 0 &&
    fitsBudget(1, usedBudget(s, root), t.limit, redo + (t.repo ? 2 : 1));
  const unknown = hasUnknown(e, root);
  const issue = unknown ? "存在执行结果待核对，请先在 Needs You 处理。" : retry?.reason || r.issue;
  const action =
    r.paused || unknown
      ? ""
      : r.state === "confirming"
        ? "confirm"
        : r.state === "changes" && ready
          ? "repair"
          : r.state === "reissue"
            ? "reissue"
            : r.state === "attention" && missing
              ? "retry"
              : finished(r.state) &&
                  s.get(
                    "SELECT 1 FROM job_runs WHERE root_job_id=? AND workspace_mode='git_worktree' AND workspace_release='retained' LIMIT 1",
                    root,
                  )
                ? "release"
                : "";
  return {
    id: root,
    revision: r.revision,
    round: r.round,
    goal: t.goal,
    state: r.state,
    stage: stateNames[r.state] ?? "需要核对",
    paused: !!r.paused,
    action,
    issue,
    budget: t.limit,
    used: usedBudget(s, root),
    received: selected.filter((a) => jobFor(s, a.job ?? a.candidate!).status === "completed")
      .length,
    total: t.workers.length,
    plan: text(lines.join("\n\n"), 8192, true),
    rows,
    notes,
  };
}
