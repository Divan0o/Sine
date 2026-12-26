import { CheckpointRef } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { GitWorkflowService } from "../../../server/src/git/GitWorkflowService.ts";
import { CheckpointStore } from "../../../server/src/checkpointing/CheckpointStore.ts";
import { readCheckpointPatch } from "../../../server/src/checkpointing/CheckpointDiffQuery.ts";
import { TaskFolders, isolatedTaskFolders } from "../../../server/src/workspace/TaskFolders.ts";
import type { Projects } from "./worktree.ts";
import { IsolatedGit } from "../../../server/src/vcs/VcsProcess.ts";

function run<A, E>(signal: AbortSignal, task: Effect.Effect<A, E>) {
  return Effect.runPromise(Effect.provideService(task, IsolatedGit, true), { signal });
}

const before = (id: string) => CheckpointRef.make("refs/sine/checkpoints/" + id + "/before");
const after = (id: string) => CheckpointRef.make("refs/sine/checkpoints/" + id + "/after");
export const projectLayers = Effect.fn("BotProjects")(function* (
  isolationRoot: string,
  ownsVault?: (parent: string) => boolean,
) {
  const git = yield* GitWorkflowService;
  const checkpoints = yield* CheckpointStore;
  const folders = yield* TaskFolders;
  const isolated = yield* isolatedTaskFolders(isolationRoot, ownsVault);
  if (!isolated) return null;
  const projects: Projects = makeProjects(git, checkpoints, folders);
  projects.claim = isolated.claim;
  projects.release = (path, owned, signal) => run(signal, isolated.release(path, owned));
  return projects;
});
function makeProjects(
  git: GitWorkflowService["Service"],
  checkpoints: CheckpointStore["Service"],
  folders: TaskFolders["Service"],
): Projects {
  return {
    removeWorktree: (repo, path, signal) =>
      run(signal, git.removeWorktree({ cwd: repo, path, force: false })),
    dropCheckpoints: (repo, id, refs, signal) => {
      const expected = new Map<CheckpointRef, string>();
      if (refs.before) expected.set(before(id), refs.before);
      if (refs.after) expected.set(after(id), refs.after);
      return run(
        signal,
        checkpoints.deleteCheckpointRefs({
          cwd: repo,
          checkpointRefs: [...expected.keys()],
          expected,
        }),
      );
    },
    resolve: (repo, signal) =>
      run(
        signal,
        Effect.gen(function* () {
          if (yield* folders.find(repo)) return { root: null, branch: null, head: null };
          const root = yield* git.repositoryRoot(repo);
          const branch = yield* git.currentBranch(repo);
          const head = yield* checkpoints.resolveCleanHead(repo);
          return { root, branch, head };
        }),
      ),
    baseline: (cwd, id, head, signal) =>
      run(signal, checkpoints.captureHeadCheckpoint({ cwd, head, checkpointRef: before(id) })),
    snapshot: (cwd, id, signal) =>
      run(
        signal,
        Effect.gen(function* () {
          const previousCheckpointRef = before(id),
            checkpointRef = after(id);
          yield* checkpoints.captureCheckpoint({ cwd, previousCheckpointRef, checkpointRef });
          return yield* readCheckpointPatch(
            checkpoints,
            {
              cwd,
              fromCheckpointRef: previousCheckpointRef,
              toCheckpointRef: checkpointRef,
              ignoreWhitespace: false,
              fallbackFromToHead: false,
            },
            60000,
          );
        }),
      ),
  };
}
