import { NodeFS, NodePath } from "./platform.ts";
import { actionsFor, botFor, type Action, type Job } from "./domain.ts";
import { badCheckpoint, hash, need } from "./guards.ts";
import type { BotStore } from "./store.ts";

// The first turn has no remote thread yet. Its local session is bound to the exact
// staged input. Once sent, the provider's thread ID comes from its receipt only.
function checkpoint(s: BotStore, j: Job) {
  const b = botFor(s, j.bot_id);
  const path = NodePath.join(s.vault(b), j.job_id);
  const stat = NodeFS.lstatSync(path, { bigint: true });
  need(
    j.thread_id &&
      j.account_stamp &&
      j.connection_stamp &&
      j.model_id &&
      j.workspace_path === path &&
      NodeFS.realpathSync.native(path) === path &&
      stat.isDirectory() &&
      (!j.workspace_pin || j.workspace_pin === stat.dev + "-" + stat.ino) &&
      stat.uid === BigInt(process.getuid?.() ?? -1) &&
      (stat.mode & 0o7777n) === 0o700n &&
      hash(j.input_prompt) === j.objective_digest,
    badCheckpoint,
  );
  const actions = actionsFor(s, j.job_id);
  const receipt = JSON.parse(actions.at(-1)?.receipt_json ?? "null");
  return JSON.stringify({
    ...(j.scope_json === "{}"
      ? {}
      : {
          scope: hash(j.scope_json),
          root: j.root_job_id,
          parent: j.parent_job_id,
          depth: j.depth,
          workspace: j.workspace_mode,
          branch: j.git_branch,
        }),
    session_id: j.thread_id,
    provider_thread_id: receipt && receipt.via !== "desktop" ? receipt.id : null,
    provider_id: j.provider_id,
    account_stamp: j.account_stamp,
    connection_stamp: j.connection_stamp,
    model_id: j.model_id,
    ...(j.thinking_level ? { thinking_level: j.thinking_level } : {}),
    auth_generation: j.auth_generation,
    workspace_path: path,
    device: String(stat.dev),
    inode: String(stat.ino),
    objective: j.objective_digest,
    actions: actionDigests(actions),
  });
}
// A retired probe no longer has a directory, but its immutable receipt
// sequence must still match the last checkpoint before it can be reused.
export function actionDigests(actions: Action[]) {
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
export function checkedHistory(s: BotStore, j: Job) {
  const actions = actionsFor(s, j.job_id);
  const saved = JSON.parse(j.checkpoint_json ?? "null");
  need(
    saved?.scope === hash(j.scope_json) &&
      (!j.thinking_level || saved.thinking_level === j.thinking_level) &&
      saved.session_id === j.thread_id &&
      saved.objective === j.objective_digest &&
      hash(j.input_prompt) === j.objective_digest &&
      JSON.stringify(saved.actions) === JSON.stringify(actionDigests(actions)),
    badCheckpoint,
  );
  return actions;
}
export function validCheckpoint(s: BotStore, j: Job) {
  try {
    return j.checkpoint_json === checkpoint(s, j);
  } catch {
    return false;
  }
}
export function saveCheckpoint(s: BotStore, j: Job) {
  const json = checkpoint(s, j);
  need(
    s.run("UPDATE job_runs SET checkpoint_json=? WHERE job_id=?", json, j.job_id) === 1,
    badCheckpoint,
  );
  need(
    s.get<{ checkpoint_json: string }>(
      "SELECT checkpoint_json FROM job_runs WHERE job_id=?",
      j.job_id,
    )?.checkpoint_json === json,
    badCheckpoint,
  );
}
