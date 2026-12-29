import { trialVariants, trialRounds, modelPhases, turnStates } from "./sineHarness.ts";
import * as Schema from "effect/Schema";
import { Rpc, RpcGroup } from "effect/rpc";

// Deliberately separate from the general server and remote RPC catalog.
const levels = ["low", "medium", "high", "xhigh"] as const;
const sourceStatus = Schema.Literals(["available", "stale", "unverified"]);
const settings = {
  name: Schema.String,
  slug: Schema.String,
  model: Schema.String,
  provider: Schema.Literals(["codex", "antigravity"]),
  files: Schema.Boolean,
  sandbox: Schema.optional(Schema.Boolean),
  controlled: Schema.optional(Schema.Boolean),
  thinking_level: Schema.optional(Schema.Literals(levels)),
  fanout: Schema.optional(Schema.Int),
};
const result = Schema.Struct({
  ok: Schema.Boolean,
  issue: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
});
const optionalText = Schema.NullOr(Schema.String);
const cursor = Schema.Struct({ daemon_epoch: Schema.String, after_seq: Schema.Int });
const head = { daemon_epoch: Schema.String, cursor_seq: Schema.Int };
const delta = Schema.Struct({
  ...head,
  resync_required: Schema.Boolean,
  events: Schema.Array(
    Schema.Struct({
      seq: Schema.Int,
      entity_type: Schema.String,
      entity_id: Schema.String,
      event_kind: Schema.String,
    }),
  ),
});
const owner = { botId: Schema.String, generation: Schema.Int };
const plan = {
  ...owner,
  name: Schema.String,
  enabled: Schema.Boolean,
  trigger_type: Schema.Literals(["cron", "fsevents"]),
  expression: Schema.String,
  timezone: Schema.String,
  missed_run_policy: Schema.Literals(["skip", "coalesce", "run_once"]),
  prompt: Schema.String,
};
const routines = Schema.Array(
  Schema.Struct({
    ...plan,
    id: Schema.String,
    skillId: Schema.String,
    paused_reason: optionalText,
    last_outcome: optionalText,
    next: Schema.NullOr(Schema.Int),
  }),
);
const skills = Schema.Array(
  Schema.Struct({ id: Schema.String, botId: Schema.String, title: Schema.String }),
);
const draft = Schema.Struct({
  jobId: Schema.String,
  title: Schema.String,
  steps: Schema.String,
  required_tools: Schema.Array(Schema.String),
});
const botView = Schema.Struct({
  removed: Schema.optional(Schema.Boolean),
  role: Schema.optional(Schema.Literals(["standard", "worker"])),
  orderRevision: Schema.Int,
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  model: Schema.String,
  provider: Schema.String,
  generation: Schema.Number,
  tier: Schema.String,
  armed: Schema.Int,
  evo_enabled: Schema.Int,
  status: Schema.String,
  thinking_level: Schema.String,
  ui_synth_json: Schema.Struct({
    waveform: Schema.String,
    track_order: Schema.Int,
    color: Schema.String,
  }),
  fanout: Schema.Int,
});
const jobView = Schema.Struct({
  cardVersion: Schema.optional(Schema.String),
  cardKind: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.NullOr(Schema.String)),
  cardId: Schema.optional(optionalText),
  cardShort: Schema.optional(optionalText),
  cardLatest: Schema.optional(optionalText),
  cardName: Schema.optional(optionalText),
  latestJobId: Schema.optional(Schema.String),
  roundNo: Schema.optional(Schema.String),
  instruction: Schema.optional(Schema.String),
  cardRevision: Schema.optional(Schema.String),
  thinking_level: optionalText,
  partial: Schema.optional(Schema.String),
  shortId: Schema.String,
  provider: Schema.String,
  previousId: optionalText,
  message: optionalText,
  connections: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      shortId: Schema.String,
      input: Schema.Int,
      sourceStatus: Schema.optional(sourceStatus),
    }),
  ),
  prompt: Schema.String,
  botId: Schema.String,
  threadId: Schema.String,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
  routineId: optionalText,
  trialId: optionalText,
  trialRound: Schema.NullOr(Schema.Int),
  variant: optionalText,
  artifact: optionalText,
  depth: Schema.Int,
  workspaceMode: Schema.String,
  effective: Schema.String,
  skip_seven_day_archive: Schema.Int,
  source: Schema.String,
  id: Schema.String,
  name: Schema.String,
  model: Schema.String,
  status: Schema.String,
  reply: optionalText,
  issue: optionalText,
  actionId: optionalText,
  actionKind: optionalText,
  sourceStatus: Schema.optional(Schema.NullOr(sourceStatus)),
  providerThreadId: optionalText,
  attempt: Schema.NullOr(Schema.Number),
  execution: optionalText,
  receipt: optionalText,
});
const ticketView = Schema.Struct({
  imageCount: Schema.optional(Schema.Int),
  thinking_level: optionalText,
  provider: Schema.String,
  id: Schema.String,
  jobId: Schema.String,
  token: Schema.String,
  title: Schema.String,
  rationale: Schema.String,
  kind: Schema.String,
  card: optionalText,
  expires: Schema.Number,
  prompt: Schema.String,
  model: Schema.String,
  name: Schema.String,
});
const actionView = Schema.Struct({
  kind: Schema.String,
  status: Schema.String,
  attempt: Schema.Int,
  receipt: optionalText,
  preview: optionalText,
});
const jobQuery = Schema.Struct({
  botId: Schema.optional(Schema.String),
  beforeId: Schema.optional(Schema.String),
  limit: Schema.optional(Schema.Int),
  blocked: Schema.optional(Schema.Boolean),
  threadIds: Schema.optional(Schema.Array(Schema.String)),
});
const jobPage = Schema.Struct({
  jobs: Schema.Array(jobView),
  beforeId: optionalText,
  loggedThreads: Schema.Array(Schema.String),
});
const variantName = Schema.Literals(trialVariants);
const outputs = Schema.Array(Schema.Struct({ id: variantName, output: Schema.String }));
export const HarnessProgress = Schema.Struct({
  round: Schema.Literals(trialRounds),
  phase: Schema.Literals(modelPhases),
  status: Schema.Literals(turnStates),
  output: Schema.optional(Schema.String),
});
const trialFields = {
  engine: Schema.Literals(["deterministic", "model"]),
  authorizationStatus: optionalText,
  proposalStatus: optionalText,
  proposalKind: optionalText,
  id: Schema.String,
  botId: Schema.String,
  rootJobId: Schema.String,
  refJobId: Schema.String,
  candidateIds: Schema.Array(Schema.String),
  mode: Schema.Literals(["parallel", "sequential"]),
  k: Schema.Int,
  status: Schema.Literals(["queued", "running", "completed", "failed", "cancelled"]),
  adopted: optionalText,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
};
const trials = Schema.Array(Schema.Struct(trialFields));
const trialKey = Schema.Struct({ trialId: Schema.String });
const routeView = Schema.Struct({
  sourceJobId: Schema.optional(Schema.String),
  targetJobId: Schema.optional(Schema.String),
  projectId: Schema.optional(Schema.String),
  id: Schema.String,
  sourceId: Schema.String,
  targetId: Schema.String,
  sourceBot: Schema.String,
  targetBot: Schema.String,
  sourceShort: Schema.String,
  targetShort: Schema.String,
  mode: Schema.String,
  autoSubmit: Schema.Int,
  revision: Schema.Int,
  status: Schema.String,
  pending: Schema.Int,
});
const roundView = Schema.Struct({
  id: Schema.String,
  sourceShort: Schema.String,
  body: Schema.String,
  state: Schema.String,
  reason: Schema.String,
  roundNo: Schema.Int,
  jobId: Schema.String,
  attempt: Schema.Int,
  status: Schema.String,
  reply: Schema.String,
  tickets: Schema.String,
  proofJobId: Schema.optional(Schema.String),
  proofSummary: Schema.optional(Schema.String),
  budget: Schema.optional(Schema.String),
  retryable: Schema.optional(Schema.Boolean),
  canProposePatch: Schema.optional(Schema.Boolean),
});
const projectFields = {
  id: Schema.String,
  state: Schema.String,
  stage: Schema.String,
  revision: Schema.Int,
  round: Schema.Int,
  paused: Schema.Boolean,
  used: Schema.Int,
  budget: Schema.Int,
};
const projectDetail = Schema.Struct({
  ...projectFields,
  goal: Schema.String,
  action: Schema.String,
  issue: Schema.String,
  plan: Schema.String,
  received: Schema.Int,
  total: Schema.Int,
  rows: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      role: Schema.String,
      round: Schema.Int,
      attempt: Schema.Int,
      botId: Schema.String,
      status: Schema.String,
      delivery: Schema.NullOr(Schema.String),
      edgeId: Schema.optional(Schema.NullOr(Schema.String)),
      cardId: Schema.optional(Schema.NullOr(Schema.String)),
      job: Schema.NullOr(Schema.String),
      retained: Schema.Int,
    }),
  ),
  notes: Schema.Array(
    Schema.Struct({
      round: Schema.Int,
      issue: Schema.String,
      owner: Schema.optional(Schema.String),
      severity: Schema.String,
      finding: Schema.String,
    }),
  ),
});
export const BotSnapshot = Schema.Struct({
  projects: Schema.optional(
    Schema.Array(Schema.Struct({ ...projectFields, goal: Schema.String, waiting: Schema.Int })),
  ),
  routes: Schema.optional(Schema.Array(routeView)),
  trials,
  loggedThreads: Schema.Array(Schema.String),
  handoffs: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      fromJob: Schema.String,
      toJob: Schema.String,
      fromBot: Schema.String,
      toBot: Schema.String,
      status: Schema.String,
      updatedAt: Schema.Int,
    }),
  ),
  routines,
  skills,
  bots: Schema.Array(botView),
  jobs: Schema.Array(jobView),
  tickets: Schema.Array(ticketView),
  blockedCount: Schema.Int,
});
// Deliberately exclude remote management from every network-facing catalog.
// Unknown payloads are checked for exact keys at the local transport boundary.
const remotePreflightStageId = Schema.Literals([
  "client",
  "connection",
  "certificate",
  "activation",
]);
const remotePreflightStageStatus = Schema.Literals(["passed", "blocked", "pending", "unchecked"]);
const remotePreflightCode = Schema.Literals([
  "ready_to_enable",
  "client_verified",
  "connection_verified",
  "cert_pending_enable",
  "activation_pending_enable",
  "stage_unchecked",
  "policy_denied",
  "unsupported_platform",
  "client_missing",
  "client_invalid",
  "client_signature_failed",
  "client_signature_timeout",
  "client_changed",
  "status_timeout",
  "status_failed",
  "status_invalid",
  "needs_login",
  "client_stopped",
  "node_offline",
  "node_expired",
  "no_ipv4",
  "address_conflict",
  "interface_missing",
  "interface_conflict",
  "interface_invalid",
  "dns_missing",
  "cert_domain_missing",
]);
const remotePreflight = Schema.Struct({
  status: Schema.Literals(["blocked", "pending"]),
  code: remotePreflightCode,
  blockedStage: Schema.optional(remotePreflightStageId),
  checkedAt: Schema.Int,
  stages: Schema.Array(
    Schema.Struct({
      id: remotePreflightStageId,
      status: remotePreflightStageStatus,
      code: remotePreflightCode,
    }),
  ),
});
const remoteResult = Schema.Struct({
  ok: Schema.Boolean,
  issue: Schema.optional(Schema.String),
  enabled: Schema.optional(Schema.Boolean),
  problem: Schema.optional(Schema.String),
  origin: Schema.optional(Schema.String),
  pairExpiresAt: Schema.optional(Schema.Int),
  preflight: Schema.optional(remotePreflight),
  pair: Schema.optional(Schema.Struct({ code: Schema.String, expiresAt: Schema.Int })),
  devices: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        createdAt: Schema.Int,
        expiresAt: Schema.Int,
      }),
    ),
  ),
});
const management = { payload: Schema.Unknown, success: remoteResult };
export const SineBotRpcGroup = RpcGroup.make(
  Rpc.make("remote.getStatus", management),
  Rpc.make("remote.createPairSession", management),
  Rpc.make("remote.listDevices", management),
  Rpc.make("remote.revokeDevice", management),
  Rpc.make("workbench.startProject", {
    payload: Schema.Unknown,
    success: Schema.Struct({
      ...result.fields,
      preflight: Schema.optional(
        Schema.Struct({
          pin: Schema.String,
          branch: Schema.String,
          baseLabel: Schema.String,
          reviewChars: Schema.Int,
          reviewFixed: Schema.Int,
          reviewReserve: Schema.Int,
          reviewAfterRepair: Schema.Int,
          bytes: Schema.Int,
          limit: Schema.Int,
          first: Schema.Int,
          oneFix: Schema.Int,
          allFix: Schema.Int,
          sends: Schema.Int,
        }),
      ),
    }),
  }),
  Rpc.make("workbench.getProject", {
    payload: Schema.Struct({ root: Schema.String }),
    success: Schema.NullOr(projectDetail),
  }),
  Rpc.make("workbench.confirmPlan", { payload: Schema.Unknown, success: result }),
  Rpc.make("workbench.resolveProject", { payload: Schema.Unknown, success: result }),
  Rpc.make("workbench.setProjectState", { payload: Schema.Unknown, success: result }),
  Rpc.make("workbench.previewImage", {
    payload: Schema.Struct({ ticketId: Schema.String, index: Schema.Int }),
    success: Schema.NullOr(
      Schema.Struct({ name: Schema.String, digest: Schema.String, base64: Schema.String }),
    ),
  }),
  Rpc.make("workbench.stageAttachment", {
    payload: Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      mime: Schema.String,
      base64: Schema.String,
    }),
    success: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        mime: Schema.String,
        digest: Schema.String,
        size: Schema.Int,
      }),
    ),
  }),
  Rpc.make("workbench.proposePatch", {
    payload: Schema.Struct({
      jobId: Schema.String,
      repo: Schema.String,
      base: Schema.String,
      allowed: Schema.Array(Schema.String),
      check: Schema.Literals(["test", "build", "lint"]),
      key: Schema.String,
    }),
    success: result,
  }),
  Rpc.make("workbench.configureTrigger", {
    payload: Schema.Struct({
      sourceId: Schema.String,
      targetId: Schema.optional(Schema.String),
      botId: Schema.optional(Schema.String),
      label: Schema.optional(Schema.String),
      instruction: Schema.optional(Schema.String),
      edgeId: Schema.optional(Schema.String),
      revision: Schema.optional(Schema.Int),
      mode: Schema.Literals(["auto", "manual", "remove"]),
      autoSubmit: Schema.Boolean,
      expectedImpact: Schema.optional(Schema.String),
      upgradeReference: Schema.optional(Schema.Boolean),
      sourceJobId: Schema.optional(Schema.String),
      targetJobId: Schema.optional(Schema.String),
    }),
    success: result,
  }),
  Rpc.make("workbench.submitForm", {
    payload: Schema.Struct({
      jobId: Schema.String,
      key: Schema.String,
      targets: Schema.Array(Schema.Struct({ edgeId: Schema.String, revision: Schema.Int })),
      title: Schema.String,
      goal: Schema.String,
      checks: Schema.String,
      constraints: Schema.String,
      includeResult: Schema.Boolean,
      newWork: Schema.Boolean,
      selection: Schema.optional(
        Schema.Struct({
          repo: Schema.String,
          base: Schema.String,
          allowed: Schema.Array(Schema.String),
        }),
      ),
      proofJobId: Schema.optional(Schema.String),
    }),
    success: result,
  }),
  Rpc.make("workbench.resolveForm", {
    payload: Schema.Struct({ id: Schema.String, accept: Schema.Boolean }),
    success: result,
  }),
  Rpc.make("workbench.retryForm", {
    payload: Schema.Struct({ jobId: Schema.String, key: Schema.String }),
    success: result,
  }),
  Rpc.make("workbench.listRounds", {
    payload: Schema.Struct({ cardId: Schema.String, offset: Schema.Int }),
    success: Schema.NullOr(Schema.Struct({ rows: Schema.Array(roundView), more: Schema.Boolean })),
  }),
  Rpc.make("workbench.create", {
    payload: Schema.Struct({
      key: Schema.String,
      name: Schema.String,
      provider: settings.provider,
      model: Schema.String,
      role: Schema.optional(Schema.Literals(["standard", "worker"])),
      waveform: Schema.String,
      color: Schema.String,
    }),
    success: result,
  }),
  Rpc.make("workbench.rename", {
    payload: Schema.Struct({ botId: Schema.String, name: Schema.String }),
    success: result,
  }),
  Rpc.make("workbench.reconnect", { payload: Schema.Struct(owner), success: result }),
  Rpc.make("workbench.track", {
    payload: Schema.Struct({
      botId: Schema.String,
      afterId: Schema.optional(Schema.String),
      anchorId: Schema.optional(Schema.String),
      revision: Schema.optional(Schema.Int),
      limit: Schema.optional(Schema.Int),
    }),
    success: Schema.NullOr(
      Schema.Struct({ jobs: Schema.Array(jobView), revision: Schema.Int, afterId: optionalText }),
    ),
  }),
  Rpc.make("workbench.move", {
    payload: Schema.Struct({
      botId: Schema.String,
      jobId: Schema.String,
      beforeId: optionalText,
      revision: Schema.Int,
    }),
    success: result,
  }),
  Rpc.make("workbench.search", {
    payload: Schema.Struct({ query: Schema.String }),
    success: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          botId: Schema.String,
          shortId: Schema.String,
          name: Schema.String,
          status: Schema.String,
          trialId: optionalText,
          variant: optionalText,
          trialRound: Schema.NullOr(Schema.Int),
          latestJobId: Schema.String,
          roundNo: Schema.String,
          instruction: Schema.String,
          cardRevision: Schema.String,
        }),
      ),
    ),
  }),
  Rpc.make("workbench.previews", {
    payload: Schema.Struct({}),
    success: Schema.Struct({ jobId: Schema.String, partial: Schema.String, attempt: Schema.Int }),
    stream: true,
  }),
  Rpc.make("workbench.reorder", {
    payload: Schema.Struct({
      ids: Schema.Array(Schema.String),
      expected_order: Schema.Array(Schema.String),
    }),
    success: result,
  }),
  Rpc.make("workbench.link", {
    payload: Schema.Struct({
      upstream: Schema.String,
      downstream: Schema.String,
      remove: Schema.Boolean,
    }),
    success: result,
  }),
  Rpc.make("workbench.manage", {
    payload: Schema.Struct({ op: Schema.String, data: Schema.String }),
    success: result,
  }),
  Rpc.make("workbench.createCard", {
    payload: Schema.Struct({
      ...owner,
      key: Schema.String,
      kind: Schema.Literals(["manual", "receiver"]),
      label: Schema.String,
      instruction: Schema.String,
    }),
    success: result,
  }),
  Rpc.make("workbench.updateCard", {
    payload: Schema.Struct({
      ...owner,
      cardId: Schema.String,
      cardVersion: Schema.Int,
      label: Schema.String,
      instruction: Schema.String,
    }),
    success: result,
  }),
  Rpc.make("workbench.send", {
    payload: Schema.Struct({
      ...owner,
      previous: Schema.String,
      cardId: Schema.optional(Schema.String),
      cardVersion: Schema.optional(Schema.Int),
      thinking_level: Schema.optional(Schema.Literals(["default", ...levels])),
      bodyOnly: Schema.optional(Schema.Boolean),
      attachmentIds: Schema.optional(Schema.Array(Schema.String)),
      prompt: Schema.String,
      key: Schema.String,
    }),
    success: result,
  }),
  Rpc.make("workbench.history", {
    payload: Schema.Struct({ jobId: Schema.String, beforeId: Schema.optional(Schema.String) }),
    success: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          id: Schema.String,
          shortId: Schema.String,
          message: Schema.String,
          reply: optionalText,
          thinking_level: optionalText,
          model: Schema.String,
          provider: Schema.String,
        }),
      ),
    ),
  }),
  Rpc.make("workbench.preferences", {
    payload: Schema.Struct({ root: Schema.String }),
    success: result,
  }),
  Rpc.make("workbench.info", {
    payload: Schema.Struct({ botId: Schema.String }),
    success: Schema.NullOr(
      Schema.Struct({
        root: Schema.String,

        folder: Schema.String,
      }),
    ),
  }),
  Rpc.make("bots.list", {
    payload: Schema.Struct({}),
    success: Schema.NullOr(Schema.Array(botView)),
  }),
  Rpc.make("bots.get", {
    payload: Schema.Struct({ botId: Schema.String }),
    success: Schema.NullOr(botView),
  }),
  Rpc.make("bots.syncMarkdownFiles", { payload: Schema.Struct(owner), success: result }),
  Rpc.make("jobs.list", { payload: jobQuery, success: Schema.NullOr(jobPage) }),
  Rpc.make("jobs.get", {
    payload: Schema.Struct({ jobId: Schema.String }),
    success: Schema.NullOr(Schema.Struct({ job: jobView, actions: Schema.Array(actionView) })),
  }),
  Rpc.make("approvals.listPending", {
    payload: Schema.Struct({}),
    success: Schema.NullOr(Schema.Struct({ ...head, data: Schema.Array(ticketView) })),
  }),
  Rpc.make("approvals.revokeByJob", {
    payload: Schema.Struct({ jobId: Schema.String, ticketId: Schema.String }),
    success: result,
  }),
  Rpc.make("bots.create", { payload: Schema.Struct(settings), success: result }),
  Rpc.make("bots.update", {
    payload: Schema.Struct({ ...settings, id: Schema.String, generation: Schema.Int }),
    success: result,
  }),
  // Preserve excess fields until the strict allowlist rejects them.
  Rpc.make("bots.updateUiSynth", { payload: Schema.Unknown, success: result }),
  Rpc.make("bots.setEvoEnabled", { payload: Schema.Unknown, success: result }),
  Rpc.make("harness.startTrial", { payload: Schema.Unknown, success: result }),
  Rpc.make("harness.cancelTrial", { payload: trialKey, success: result }),
  Rpc.make("harness.listTrials", {
    payload: Schema.Struct({
      botId: Schema.optional(Schema.String),
      beforeId: Schema.optional(Schema.String),
      limit: Schema.optional(Schema.Int),
    }),
    success: Schema.NullOr(trials),
  }),
  Rpc.make("harness.getTrial", {
    payload: trialKey,
    success: Schema.NullOr(
      Schema.Struct({
        ...trialFields,
        summary: optionalText,
        variants: outputs,
        lesson: optionalText,
        selectedRound: Schema.optional(Schema.Int),
        progress: Schema.optional(Schema.Array(HarnessProgress)),
        rounds: Schema.Array(
          Schema.Struct({
            round: Schema.Int,
            general: Schema.String,
            domain: Schema.String,
            adopted: variantName,
            rationale: Schema.String,
            variants: outputs,
          }),
        ),
      }),
    ),
  }),
  Rpc.make("bots.setStatus", {
    payload: Schema.Struct({ ...owner, status: Schema.Literals(["active", "paused", "archived"]) }),
    success: result,
  }),
  Rpc.make("jobs.dispatchCode", {
    payload: Schema.Struct({
      botId: Schema.String,
      key: Schema.String,
      repo: Schema.String,
      check: Schema.Literals(["test", "build", "lint"]),
    }),
    success: result,
  }),
  Rpc.make("jobs.handoff", {
    payload: Schema.Struct({
      botId: Schema.String,
      key: Schema.String,
      parentId: Schema.String,
      prompt: Schema.String,
      requested: Schema.optional(
        Schema.Literals(["L0_READONLY", "L1A_FILE_IO", "L1B_SANDBOX_EXEC"]),
      ),
    }),
    success: result,
  }),
  Rpc.make("jobs.grantCli", { payload: Schema.Struct({ jobId: Schema.String }), success: result }),
  Rpc.make("jobs.dispatch", {
    payload: Schema.Struct({
      botId: Schema.String,
      prompt: Schema.String,
      key: Schema.String,
      depth: Schema.Int,
    }),
    success: result,
  }),
  Rpc.make("jobs.cancel", {
    payload: Schema.Struct({
      jobId: Schema.String,
      includeIndependent: Schema.optional(Schema.Boolean),
      expected: Schema.optional(Schema.String),
    }),
    success: result,
  }),
  Rpc.make("jobs.verifyUnknownAction", {
    payload: Schema.Struct({
      jobId: Schema.String,
      actionId: Schema.String,
      attempt: Schema.Int,
      choice: Schema.Literals(["completed", "resend", "abort"]),
    }),
    success: result,
  }),
  Rpc.make("approvals.decide", {
    payload: Schema.Struct({
      ticketId: Schema.String,
      token: Schema.String,
      decision: Schema.Literals(["approve", "reject"]),
    }),
    success: result,
  }),
  Rpc.make("jobs.getTrackSnapshot", {
    payload: Schema.Struct({}),
    success: Schema.NullOr(Schema.Struct({ ...head, data: BotSnapshot })),
  }),
  Rpc.make("jobs.listEventsSince", { payload: cursor, success: Schema.NullOr(delta) }),
  Rpc.make("jobs.subscribeDelta", { payload: cursor, success: delta, stream: true }),
  Rpc.make("bots.setAutoTrigger", {
    payload: Schema.Struct({
      ...owner,
      enabled: Schema.Boolean,
      queued_job_policy: Schema.Literals(["cancel_queued", "drain"]),
    }),
    success: result,
  }),
  Rpc.make("routines.list", { payload: Schema.Struct({}), success: Schema.NullOr(routines) }),
  Rpc.make("routines.upsert", {
    payload: Schema.Struct({
      ...plan,
      id: Schema.optional(Schema.String),
      skillId: Schema.optional(Schema.String),
      supersedes: Schema.optional(Schema.Int),
    }),
    success: result,
  }),
  Rpc.make("routines.setEnabled", {
    payload: Schema.Struct({ id: Schema.String, enabled: Schema.Boolean }),
    success: result,
  }),
  Rpc.make("routines.triggerNow", {
    payload: Schema.Struct({ id: Schema.String, key: Schema.String }),
    success: result,
  }),
  Rpc.make("memory.propose", {
    payload: Schema.Struct({ jobId: Schema.String, addition: Schema.String }),
    success: result,
  }),
  Rpc.make("skills.list", { payload: Schema.Struct({}), success: Schema.NullOr(skills) }),
  Rpc.make("skills.extractFromJob", {
    payload: Schema.Struct({ jobId: Schema.String }),
    success: Schema.NullOr(draft),
  }),
  Rpc.make("skills.save", { payload: draft, success: result }),
);
