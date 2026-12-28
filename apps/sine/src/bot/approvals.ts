import { projectAction } from "./projectReview.ts";
import { liveDelivery } from "./forms.ts";
import { partialContext, sameExperience, withExperience } from "./experience.ts";
import { attachmentDigestList, scopeAttachments, verifyAttachments } from "./attachments.ts";
import { validAuthorization } from "./modelProof.ts";
import { validTrialProof } from "./trialProof.ts";
import { NodeCrypto } from "./platform.ts";
import { saveCheckpoint, validCheckpoint } from "./checkpoint.ts";
import {
  authorized,
  jobFor,
  isTrialJob,
  tier,
  transition,
  type Job,
  type Provider,
} from "./domain.ts";
import { hash, invalid, need, stale, text } from "./guards.ts";
import type { BotStore } from "./store.ts";

type Ticket = {
  preview_json: string;
  action_kind: string;
  base_file_sha256: string | null;
  job_id: string;
  ticket_id: string;
  decision_token: string;
  payload_json: string;
  payload_sha256: string;
  auth_generation: number;
};
export type Decision = { ticketId: string; token: string; decision: "approve" | "reject" };
export type LocalAction = {
  kind: keyof typeof titles;
  preview: string;
};
const titles = {
  "harness.authorize": "批准将本轮对照输入和中间结果发送至指定模型？",
  "experience.append": "将本次实测经验追加到 EXPERIENCE.md？",
  "memory.append": "将本次实测经验追加到 MEMORY.md？",
  "skill.draft": "将本次实测步骤保存为技能？",
  "routine.prompt": "将本次实测步骤追加到例程提示词？",
  handoff_escalation: "允许本次委派增加权限？",
  "worktree.apply": "将以下补丁应用到隔离工作树？",
  "worktree.merge": "将以下改动合并到原分支？",
  "sandbox.run": "允许在强隔离环境中运行一次检查？",
};
export function requestApproval(
  s: BotStore,
  j: Job,
  now: number,
  change?: { base: string; target: string; diff: string; conflict: boolean },
  op?: LocalAction,
) {
  const id = NodeCrypto.randomUUID();
  const parsedScope = JSON.parse(j.scope_json);
  projectAction(s, j, op?.kind ?? (change ? "memory.append" : "provider.send"));
  need(!parsedScope.verificationOf || op?.kind !== "worktree.merge", stale);
  if (parsedScope.workerPatch) {
    need(
      op &&
        !change &&
        !isTrialJob(j) &&
        j.workspace_mode === "git_worktree" &&
        tier(s, j) !== "L0_READONLY" &&
        ["worktree.apply", "sandbox.run", "worktree.merge"].includes(op.kind),
      invalid,
    );
  } else if (op?.kind === "worktree.apply") {
    need(false, invalid);
  }
  const send = !change && !op ? withExperience(j) : j;
  const attachments = !change && !op ? scopeAttachments(j) : [];
  const contextNotice =
    (!op || op.kind === "harness.authorize") &&
    !change &&
    JSON.parse(j.scope_json).omittedExperience
      ? partialContext
      : "";
  const payload = JSON.stringify({
    ...(send !== j || attachments.length || (parsedScope.project && !op)
      ? { scope: hash(j.scope_json), preview: send.objective_digest }
      : {}),
    ...(attachments.length ? { attachments: attachmentDigestList(attachments) } : {}),
    ...(op
      ? { kind: op.kind, scope: hash(j.scope_json), preview: hash(text(op.preview, 65536, true)) }
      : {}),
    ...(change ? { base: change.base, target: change.target } : {}),
    session: j.thread_id,
    model: j.model_id,
    ...(j.thinking_level ? { thinking_level: j.thinking_level } : {}),
    objective: j.objective_digest,
  });
  const title = op
    ? change?.conflict
      ? "内容已变化，请重新确认。" + titles[op.kind]
      : titles[op.kind]
    : change
      ? change.conflict
        ? "记忆已变化，重新确认追加内容？"
        : "追加到本机记忆？"
      : "将本次任务发送至指定模型？";
  const options = ["批准一次", "拒绝"];
  const card = {
    version: "1.0",
    createSurface: {
      surfaceId: "approval",
      catalogId: "sine.cards.v1",
      components: [{ id: "root", component: "Choice", title, items: options }],
    },
  };
  s.run(
    `INSERT INTO approval_tickets(ticket_id,job_id,bot_id,risk_level,action_kind,title,rationale,payload_json,payload_sha256,base_file_sha256,preview_json,a2ui_card_json,options_json,status,decision_token,auth_generation,expires_at,created_at)
  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?,?)`,
    id,
    j.job_id,
    j.bot_id,
    op?.kind === "harness.authorize" || (!op && !change) ? "L3" : "L2",
    op ? op.kind : change ? "memory.append" : "provider.send",
    title,
    op?.kind === "harness.authorize"
      ? "仅授权本次模型对照，预计每轮消耗普通任务 3–4 倍额度。超出本轮须重新确认。" + contextNotice
      : op
        ? op.kind === "sandbox.run"
          ? "当前不能静默执行。批准后仍须通过系统隔离检查。"
          : op.kind === "worktree.apply"
            ? "仅将下方完整补丁应用到隔离工作树，不会修改原分支。"
            : "仅批准下方操作。本次授权不会改变助手的默认权限。"
        : change
          ? "只在本机写入。加号表示新增行。"
          : "仅发送下方文字，可能消耗模型额度。" + contextNotice,
    payload,
    hash(payload),
    change?.base ?? null,
    JSON.stringify(
      op
        ? { diff: op.preview }
        : change
          ? { diff: change.diff }
          : attachments.length
            ? { model: j.model_id, diff: send.input_prompt, attachments }
            : send !== j
              ? { model: j.model_id, diff: send.input_prompt }
              : { model: j.model_id },
    ),
    JSON.stringify(card),
    JSON.stringify(options),
    NodeCrypto.randomUUID(),
    j.auth_generation,
    now + 15 * 60_000,
    now,
  );
  saveCheckpoint(s, j);
  transition(s, j, "needs_approval", now);
  if (isTrialJob(j)) {
    const scope = JSON.parse(j.scope_json);
    const grant = op?.kind === "harness.authorize";
    need(
      op &&
        scope.role === "coordinator" &&
        (grant ? scope.modelPlan : scope.offer?.kind === op.kind) &&
        s.run(
          grant
            ? "UPDATE harness_trials SET authorization_ticket_id=?,updated_at=? WHERE root_job_id=? AND trial_id=? AND engine='model' AND status='queued' AND authorization_ticket_id IS NULL"
            : "UPDATE harness_trials SET proposal_ticket_id=?,updated_at=? WHERE root_job_id=? AND trial_id=? AND status='completed' AND adopted_variant!='reference'",
          id,
          now,
          j.job_id,
          scope.harness,
        ) === 1,
      invalid,
    );
    s.event("harness_trial", scope.harness, grant ? "authorization" : "proposal", now);
  }
  s.event("ticket", id, "pending", now);
}
// Mobile re-resolves the reviewed projection and the private token under the same
// write lock. Transport provenance is never read from a decoded client object.
export type DecisionRequest = Decision | ((now: number) => Decision);
export function decide(
  s: BotStore,
  provider: Provider,
  request: DecisionRequest,
  clock: () => number,
) {
  return s.tx(() => {
    const input = typeof request === "function" ? request(clock()) : request;
    const now = clock();
    need(input.decision === "approve" || input.decision === "reject", invalid);
    const approved = input.decision === "approve";
    const status = approved ? "approved" : "rejected";
    const result = s.db
      .prepare(
        `UPDATE approval_tickets SET status=:status,decided_at=:now_ms,
       decided_option_id=:decision,decided_via=:via
       WHERE ticket_id=:id AND status='pending' AND decision_token=:token
       AND auth_generation=(SELECT auth_generation FROM bots WHERE bot_id=approval_tickets.bot_id AND status='active')
       AND expires_at > :now_ms
       AND EXISTS (SELECT 1 FROM job_runs j WHERE j.job_id=approval_tickets.job_id AND j.bot_id=approval_tickets.bot_id
         AND j.auth_generation=approval_tickets.auth_generation AND j.status='needs_approval')`,
      )
      .run({
        status,
        decision: input.decision,
        via: typeof request === "function" ? "mobile_pwa" : "desktop",
        now_ms: now,
        id: input.ticketId,
        token: input.token,
      });
    need(result.changes === 1, stale);
    const t = s.get<Ticket>("SELECT * FROM approval_tickets WHERE ticket_id=?", input.ticketId);
    need(t, stale);
    const j = jobFor(s, t.job_id);
    const parsedScope = JSON.parse(j.scope_json);
    need(!parsedScope.verificationOf || t.action_kind !== "worktree.merge", stale);
    if (parsedScope.project) {
      need(typeof request !== "function", stale);
      if (approved) projectAction(s, j, t.action_kind, provider);
    }
    if (approved && j.parent_job_id) {
      need(
        !s.get(
          `SELECT 1 FROM job_runs p JOIN bots b USING(bot_id)
        WHERE (p.job_id=? OR p.job_id=?) AND b.status='paused'`,
          j.parent_job_id,
          j.root_job_id,
        ),
        stale,
      );
    }
    const { experience, modelPlan, conversation } = parsedScope;
    const attachments = t.action_kind === "provider.send" ? scopeAttachments(j) : [];
    const hasAtt = attachments.length > 0;
    const grant = t.action_kind === "harness.authorize";
    if (grant) need(modelPlan && isTrialJob(j), stale);
    const enriched = t.action_kind === "provider.send" && !!experience;
    if (
      experience ||
      hasAtt ||
      modelPlan ||
      conversation ||
      parsedScope.delivery ||
      parsedScope.workerPatch
    )
      need(typeof request !== "function", stale);
    if (!approved) {
      s.event("ticket", t.ticket_id, status, now);
      transition(s, j, "failed", now, "rejected");
      return { jobId: j.job_id, outcome: "rejected" as const };
    }
    if (
      !liveDelivery(s, j) ||
      !authorized(s, j, provider) ||
      !validCheckpoint(s, j) ||
      (t.action_kind === "provider.send" && !verifyAttachments(s, j)) ||
      (enriched && !sameExperience(s, j.bot_id, experience)) ||
      (grant
        ? !validAuthorization(s, j, t.ticket_id) || !sameExperience(s, j.bot_id, modelPlan.prior)
        : isTrialJob(j) && !validTrialProof(s, j))
    ) {
      s.run(
        "UPDATE approval_tickets SET status='revoked',decided_via='system_revoke',decided_option_id=NULL WHERE ticket_id=?",
        t.ticket_id,
      );
      s.event("ticket", t.ticket_id, "revoked", now);
      transition(s, j, "blocked", now, "checkpoint");
      return { jobId: j.job_id, outcome: "revoked" as const };
    }
    const memory = t.action_kind === "memory.append";
    const trial = isTrialJob(j);
    if (t.action_kind === "worktree.apply") {
      need(
        parsedScope.workerPatch &&
          !trial &&
          j.workspace_mode === "git_worktree" &&
          tier(s, j) !== "L0_READONLY",
        stale,
      );
    }
    if (parsedScope.workerPatch) {
      need(
        !trial &&
          j.workspace_mode === "git_worktree" &&
          tier(s, j) !== "L0_READONLY" &&
          ["worktree.apply", "sandbox.run", "worktree.merge"].includes(t.action_kind),
        stale,
      );
      if (t.action_kind === "sandbox.run" || t.action_kind === "worktree.merge") {
        need(
          s.get(
            `SELECT 1 FROM action_executions WHERE job_id=? AND bot_id=? AND action_kind='worktree.apply'
             AND ticket_id IS NOT NULL AND status='confirmed_success'`,
            j.job_id,
            j.bot_id,
          ),
          stale,
        );
      }
      if (t.action_kind === "worktree.merge") {
        need(
          s.get(
            `SELECT 1 FROM action_executions WHERE job_id=? AND bot_id=? AND action_kind='sandbox.run'
             AND ticket_id IS NOT NULL AND status='confirmed_success'`,
            j.job_id,
            j.bot_id,
          ),
          stale,
        );
      }
    }
    const local = Object.hasOwn(titles, t.action_kind) && (!memory || trial);
    const locked =
      memory || t.action_kind === "experience.append" || t.action_kind === "routine.prompt";
    need(locked ? t.base_file_sha256 : local || t.action_kind === "provider.send", invalid);
    if (trial && !grant)
      need(
        local &&
          JSON.parse(j.scope_json).offer?.kind === t.action_kind &&
          s.get(
            "SELECT 1 FROM harness_trials WHERE proposal_ticket_id=? AND bot_id=? AND root_job_id=? AND status='completed' AND adopted_variant!='reference'",
            t.ticket_id,
            j.bot_id,
            j.job_id,
          ),
        stale,
      );
    const preview = JSON.parse(t.preview_json);
    const send = enriched || hasAtt ? withExperience(j) : j;
    need(
      (!enriched || preview.diff === send.input_prompt) &&
        (!hasAtt ||
          (preview.diff === send.input_prompt &&
            JSON.stringify(preview.attachments) === JSON.stringify(attachments))) &&
        t.payload_sha256 === hash(t.payload_json) &&
        t.payload_json ===
          JSON.stringify({
            ...(enriched || hasAtt || (parsedScope.project && !local)
              ? { scope: hash(j.scope_json), preview: send.objective_digest }
              : {}),
            ...(hasAtt ? { attachments: attachmentDigestList(attachments) } : {}),
            ...(local
              ? {
                  kind: t.action_kind,
                  scope: hash(j.scope_json),
                  preview: hash(preview.diff),
                }
              : {}),
            ...(locked
              ? { base: t.base_file_sha256, target: JSON.parse(t.payload_json).target }
              : {}),
            session: j.thread_id,
            model: j.model_id,
            ...(j.thinking_level ? { thinking_level: j.thinking_level } : {}),
            objective: j.objective_digest,
          }),
      invalid,
    );
    const id = NodeCrypto.randomUUID();
    s.event("ticket", t.ticket_id, status, now);
    s.run(
      `INSERT INTO action_executions(action_id,job_id,ticket_id,bot_id,action_kind,target_summary,payload_json,payload_sha256,external_idem_key,auth_generation,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,'pending_exec',?,?)`,
      id,
      j.job_id,
      t.ticket_id,
      j.bot_id,
      t.action_kind,
      local ? t.action_kind : memory ? "MEMORY.md" : j.model_id,
      t.payload_json,
      t.payload_sha256,
      NodeCrypto.randomUUID(),
      j.auth_generation,
      now,
      now,
    );
    transition(s, j, "running", now);
    s.event("action", id, "pending_exec", now);
    saveCheckpoint(s, j);
    return { jobId: j.job_id, outcome: "approved" as const };
  });
}
