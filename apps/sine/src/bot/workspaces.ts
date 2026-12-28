import { NodeFS, NodePath } from "./platform.ts";
import { botFor, jobFor } from "./domain.ts";
import { privateDirectoryId } from "./files.ts";
import { need, badFolder, recordId } from "./guards.ts";
import type { BotEngine } from "./orchestrator.ts";
import type { CodeScope } from "./codeJob.ts";
import { Worktree } from "./worktree.ts";

const retired =
  "status IN ('completed','failed','cancelled','expired') AND workspace_pin IS NOT NULL AND workspace_release IS NULL";
export function claimFolder(e: BotEngine, root: string, id: string) {
  need(e.s.db.isTransaction && recordId(id), badFolder);
  const target = NodePath.join(root, id);
  const create = (path: string) => {
    need(target === path, badFolder);
    NodeFS.mkdirSync(path, { mode: 0o700 });
    const pin = privateDirectoryId(path);
    e.s.onRollback(() => {
      if (privateDirectoryId(path) === pin) NodeFS.rmdirSync(path);
    });
    return pin;
  };
  const lease = e.projects?.claim
    ? e.projects.claim(root, id, create)
    : { target, pin: create(target) };
  need(lease && lease.target === target, badFolder);
  return lease;
}

// A terminal row is the durable cleanup request. Never infer ownership from
// a path alone, delete recursively, or remove a checkout with local changes.
export class WorkspaceCleanup {
  readonly pending = new Map<string, Promise<void>>();
  private readonly stop = new AbortController();
  close() {
    this.stop.abort();
  }
  recover(e: BotEngine) {
    for (const row of e.s.all<{ job_id: string }>("SELECT job_id FROM job_runs WHERE " + retired))
      this.enqueue(e, row.job_id);
  }
  enqueue(e: BotEngine, id: string) {
    if (this.pending.has(id) || e.closing) return;
    const task = Promise.resolve(e.active.get(id))
      .then(async () => {
        if (e.closing) return;
        let released = false;
        try {
          released = await this.retire(e, id);
        } catch {
          /* Leave ambiguous ownership intact. */
        }
        if (!e.closing)
          e.s.tx(() => {
            const updated = e.s.run(
              "UPDATE job_runs SET workspace_release=? WHERE job_id=? AND " + retired,
              released ? "released" : "retained",
              id,
            );
            if (updated) {
              const step = e.s.get<{ root: string }>(
                "SELECT root FROM project_steps JOIN project_runs USING(root) WHERE job=? AND role='I' AND project_runs.state IN ('completed','cancelled','failed')",
                id,
              );
              if (step) {
                e.s.run("UPDATE project_runs SET revision=revision+1 WHERE root=?", step.root);
                e.s.event("workbench", step.root, "workspace", e.clock());
              }
            }
          });
      })
      .catch(() => {
        /* A failed bookkeeping write is retried on restart. */
      })
      .finally(() => {
        this.pending.delete(id);
      });
    this.pending.set(id, task);
  }
  private async retire(e: BotEngine, id: string) {
    const { s, projects } = e;
    const job = jobFor(s, id);
    const root = s.vault(botFor(s, job.bot_id)),
      path = job.workspace_path,
      pin = job.workspace_pin;
    need(
      pin &&
        !job.workspace_release &&
        recordId(id) &&
        path === NodePath.join(root, id) &&
        ["completed", "failed", "cancelled", "expired"].includes(job.status),
      badFolder,
    );
    const owned = () => privateDirectoryId(path) === pin;
    const present = NodeFS.lstatSync(path, { throwIfNoEntry: false });
    if (present) need(owned(), badFolder);
    const scope: CodeScope = JSON.parse(job.scope_json);
    if (
      job.workspace_mode === "git_worktree" &&
      scope.base &&
      (!present || NodeFS.lstatSync(NodePath.join(path, ".git"), { throwIfNoEntry: false }))
    ) {
      need(
        projects && job.git_branch === "sine/" + id && scope.repo === scope.base.repo,
        badFolder,
      );
      const git = new Worktree(path, id, this.stop.signal, pin);
      await git.retire(projects, scope.base, scope.change, scope.checkpoints ?? {});
      return true;
    }
    if (!present) return true;
    if (projects?.release) return projects.release(path, owned, this.stop.signal);
    // Offline engine without the interactive server layer.
    if (!owned()) return false;
    NodeFS.rmdirSync(path);
    return true;
  }
}
