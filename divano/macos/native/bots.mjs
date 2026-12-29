import { BotReads } from "./botReads.mjs";
import {
  trialVariants as variants,
  modelPhases as phases,
  turnStates as states,
  trialRounds,
  trialWrites,
  trialLimits as limits,
  isProbe,
} from "../../../packages/contracts/src/sineHarness.ts";
import { need, safeIssue, localError, uuid } from "./store.mjs";
import { isUUID } from "./proposal.mjs";
import { isReadOnlyRoom } from "./timeline.mjs";
import {
  deviceLifetime,
  deviceLimit,
  issuedCode,
  pairLifetime,
  privateOrigin,
} from "./remotePolicy.mjs";
import { botIssues, harnessText } from "./botShared.mjs";
const messages = {
  ...botIssues,
  unavailable: "无法连接任务库，请核对本机服务。",
};
const failed = "操作未确认，请刷新核对。没有自动重发。";
const knownMessage = (table, key) => {
  const index = typeof key === "string" ? key : Number.isSafeInteger(key) ? String(key) : "";
  return index && Object.hasOwn(table, index) ? table[index] : failed;
};
const connections = new WeakMap();
function roomThreads(room) {
  return [
    room.id,
    room.threadId,
    ...(room.entries ?? []).flatMap((entry) =>
      (entry.packets ?? []).map((packet) => packet.threadId),
    ),
  ].filter(isUUID);
}
function existingRoom(c, job) {
  if (!c.store || !c.rooms) return;
  const keys = new Set([job.threadId, job.providerThreadId].filter(isUUID));
  const matching = c
    .rooms()
    .filter(
      (room) =>
        !room.archived &&
        !isReadOnlyRoom(room, c.store.environment) &&
        roomThreads(room).some((id) => keys.has(id)),
    );
  // An ambiguous match must not navigate to an unrelated room.
  return matching.length === 1 ? matching[0].id : undefined;
}
const pick = (row, keys) =>
  Object.fromEntries(keys.filter((k) => Object.hasOwn(row, k)).map((k) => [k, row[k]]));
const projectFields = ["id", "stage", "state", "revision", "round", "paused", "used", "budget"];
const jobKeys = [
  "cardKind",
  "cardVersion",
  "projectId",
  "cardId",
  "cardShort",
  "cardLatest",
  "cardName",
  "latestJobId",
  "roundNo",
  "instruction",
  "cardRevision",
  "thinking_level",
  "shortId",
  "provider",
  "previousId",
  "message",
  "partial",
  "id",
  "prompt",
  "botId",
  "threadId",
  "createdAt",
  "updatedAt",
  "routineId",
  "trialId",
  "trialRound",
  "variant",
  "artifact",
  "depth",
  "workspaceMode",
  "effective",
  "skip_seven_day_archive",
  "source",
  "name",
  "model",
  "status",
  "reply",
  "issue",
  "actionId",
  "actionKind",
  "attempt",
  "execution",
  "receipt",
];
const ticketKeys = [
  "imageCount",
  "thinking_level",
  "provider",
  "id",
  "jobId",
  "title",
  "rationale",
  "kind",
  "card",
  "expires",
  "prompt",
  "model",
  "name",
];
const decisions = ["pending", "approved", "rejected", "expired", "revoked", "conflict", "modified"];
const publications = [
  ...decisions,
  "applied",
  "reconfirm",
  "cancelled",
  "failed",
  "blocked",
  "needs_verification",
];
const targets = Object.values(trialWrites);
function readable(value, max) {
  need(typeof value === "string", messages[0]);
  return harnessText(value.toWellFormed(), max);
}
function displayOutputs(items) {
  need(Array.isArray(items) && items.length === variants.length, messages[0]);
  return items.map(({ id, output }, i) => {
    need(id === variants[i], messages[0]);
    return { id, output: readable(output, limits.output) };
  });
}
// Reports are read-only. Never forward the raw RPC object to the Swift pipe.
function displayTrial(t) {
  need(
    isUUID(t?.id) &&
      isUUID(t.botId) &&
      isUUID(t.rootJobId) &&
      isUUID(t.refJobId) &&
      Array.isArray(t.candidateIds) &&
      t.candidateIds.length === 2 &&
      t.candidateIds.every(isUUID),
    messages[0],
  );
  const {
    engine = "deterministic",
    authorizationStatus = null,
    proposalKind = null,
    proposalStatus = null,
  } = t;
  need(
    ["model", "deterministic"].includes(engine) &&
      (authorizationStatus === null || decisions.includes(authorizationStatus)) &&
      (proposalKind === null || targets.includes(proposalKind)) &&
      (proposalStatus === null || publications.includes(proposalStatus)) &&
      (t.adopted === null || variants.includes(t.adopted)) &&
      ["sequential", "parallel"].includes(t.mode) &&
      trialRounds.includes(t.k) &&
      ["queued", "running", "completed", "failed", "cancelled"].includes(t.status) &&
      Number.isSafeInteger(t.createdAt) &&
      Number.isSafeInteger(t.updatedAt),
    messages[0],
  );
  const {
    id,
    botId,
    rootJobId,
    refJobId,
    candidateIds,
    mode,
    k,
    status,
    adopted,
    createdAt,
    updatedAt,
  } = t;
  return {
    engine,
    authorizationStatus,
    proposalKind,
    proposalStatus,
    id,
    botId,
    rootJobId,
    refJobId,
    candidateIds,
    mode,
    k,
    status,
    adopted,
    createdAt,
    updatedAt,
  };
}
function displayRationale(value) {
  try {
    return readable(value, limits.rationale);
  } catch {
    return safeIssue(localError("判定说明未通过安全检查，已隐藏。"));
  }
}
function displayProgress(steps, k) {
  need(Array.isArray(steps) && steps.length <= k * limits.callsPerRound + 1, messages[0]);
  let last = -1;
  return steps.map(({ round, phase, status, output }) => {
    const index = phases.indexOf(phase);
    const position = (round - 1) * phases.length + index;
    need(
      trialRounds.includes(round) &&
        round <= k &&
        index >= 0 &&
        position > last &&
        (phase !== "reflect" || round === k) &&
        states.includes(status),
      messages[0],
    );
    last = position;
    const probe = status === "confirmed_success" && isProbe(phase);
    return { round, phase, status, ...(probe ? { output: readable(output, limits.output) } : {}) };
  });
}
function displayReport(report) {
  const view = displayTrial(report);
  if (view.status !== "completed") {
    const partial = view.engine === "model" && ["failed", "cancelled"].includes(view.status);
    return {
      ...view,
      adopted: null,
      proposalKind: null,
      proposalStatus: null,
      variants: [],
      summary: null,
      rounds: [],
      lesson: null,
      ...(partial ? { progress: displayProgress(report.progress ?? [], view.k) } : {}),
    };
  }
  const rounds = report.rounds ?? [];
  need(
    Array.isArray(rounds) && rounds.length === (view.engine === "model" ? view.k : 0),
    messages[0],
  );
  const selectedRound = report.selectedRound ?? rounds.length;
  need(
    Number.isInteger(selectedRound) &&
      selectedRound <= rounds.length &&
      (rounds.length === 0
        ? selectedRound === 0
        : selectedRound > 0 && rounds[selectedRound - 1].adopted === view.adopted),
    messages[0],
  );
  return {
    ...view,
    ...(selectedRound ? { selectedRound } : {}),
    summary: readable(report.summary, limits.summary),
    lesson: report.lesson ? readable(report.lesson, limits.lesson) : null,
    variants: displayOutputs(report.variants),
    rounds: rounds.map((r, i) => {
      need(r.round === i + 1 && variants.includes(r.adopted), messages[0]);
      return {
        round: r.round,
        adopted: r.adopted,
        general: readable(r.general, limits.strategy),
        domain: readable(r.domain, limits.strategy),
        rationale: displayRationale(r.rationale),
        variants: displayOutputs(r.variants),
      };
    }),
  };
}
const blockedReasons = new Map([
  ["project_wait", "候选已停驻，等待项目评审。"],
  ["routine_prompt", botIssues[5]],
  ["experience_capacity", botIssues[6]],
  ["library_capacity", botIssues[7]],
]);
function displayJob(item) {
  const job = pick(item, jobKeys);
  if (Array.isArray(item.connections))
    job.connections = item.connections
      .filter((x) => isUUID(x.id) && /^#T-\d+$/u.test(x.shortId))
      .map((x) => ({
        ...pick(x, ["id", "shortId", "input"]),
        ...(x.input === 1 && ["available", "stale", "unverified"].includes(x.sourceStatus)
          ? { sourceStatus: x.sourceStatus }
          : {}),
      }));
  if (["available", "stale", "unverified"].includes(item.sourceStatus))
    job.sourceStatus = item.sourceStatus;
  if (job.trialId && job.reply) job.reply = readable(job.reply, limits.output);
  const issue = job.status === "blocked" && blockedReasons.get(job.issue);
  return issue ? { ...job, statusNote: safeIssue(localError(issue)) } : job;
}

// Resolve only actual desktop conversation keys, including those older than
// the track window. No daemon access to the desktop database.
export async function checkRunlog(c, rooms) {
  if (!c.rpc?.supportsBots || !rooms.length) return;
  const ids = [
    ...new Set(rooms.filter((r) => !isReadOnlyRoom(r, c.store.environment)).flatMap(roomThreads)),
  ];
  if (!ids.length) return;
  const inbox = connections.get(c);
  need(inbox && !c.closed, messages.unavailable);
  await inbox.queue(async () => {
    const matches = new Set();
    for (let i = 0; i < ids.length; i += 128) {
      const threadIds = ids.slice(i, i + 128);
      const page = await c.rpc.request("jobs.list", { threadIds }).catch(() => null);
      need(
        Array.isArray(page?.loggedThreads) &&
          page.loggedThreads.every((id) => threadIds.includes(id)),
        messages.unavailable,
      );
      for (const id of page.loggedThreads) matches.add(id);
    }
    for (const id of ids) {
      if (matches.has(id)) inbox.linked.add(id);
      else inbox.linked.delete(id);
    }
    c.loggedThreads = new Set([...inbox.linked, ...inbox.recent]);
  }, false);
}
const historical = new Set([
  "workbench.getProject",
  "workbench.info",
  "workbench.history",
  "workbench.listRounds",
  "workbench.previewImage",
  "workbench.track",
  "workbench.search",
  "jobs.get",
  "jobs.list",
  "skills.extractFromJob",
  "harness.listTrials",
  "harness.getTrial",
]);
const agentOperations = new Set(["status", "enable", "allow", "resolve", "revoke"]);
function urgentControl(a) {
  if (typeof a.data !== "string" || a.data.length > 8192) return false;
  const input = JSON.parse(a.data);
  if (
    !input ||
    Array.isArray(input) ||
    typeof input !== "object" ||
    Object.keys(input).length !== 1
  )
    return false;
  return (
    (a.managementOp === "revoke" && isUUID(input.id)) ||
    (a.managementOp === "enable" && input.enabled === false)
  );
}

const projectDecisions = new Set([
  "workbench.confirmPlan",
  "workbench.resolveProject",
  "workbench.setProjectState",
]);
const formMethods = new Set([
  ...projectDecisions,
  "workbench.startProject",
  "workbench.configureTrigger",
  "workbench.submitForm",
  "workbench.resolveForm",
  "workbench.retryForm",
]);
class Inbox {
  projectionId = uuid();
  projectionSeq = 0;
  controlGeneration = 0;
  reads = new BotReads(localError(messages.unavailable));
  invalidateReads() {
    this.reads.close();
    this.reads = new BotReads(localError(messages.unavailable));
  }
  tickets = new Map();
  linked = new Set();
  recent = [];
  tail = Promise.resolve();
  refreshing = null;
  constructor(c) {
    this.c = c;
  }
  queue(operation, refresh = true) {
    const task = this.tail.then(() => (this.c.closed ? undefined : operation()));
    this.tail = task.catch((error) => {
      if (refresh) this.lost(error);
    });
    return task;
  }
  refresh(reset = false) {
    if (this.c.closed) return Promise.resolve();
    if (this.refreshing) {
      if (!reset || this.refreshing.reset) return this.refreshing.promise;
      const next = this.refreshing.promise.then(
        () => (this.c.closed ? undefined : this.refresh(true)),
        () => (this.c.closed ? undefined : this.refresh(true)),
      );
      next.catch(() => {});
      return next;
    }
    const entry = { reset, promise: null };
    const clear = () => {
      if (this.refreshing === entry) this.refreshing = null;
    };
    entry.promise = this.queue(() => this.snapshot(reset).finally(clear)).finally(clear);
    entry.promise.catch(() => {});
    this.refreshing = entry;
    return entry.promise;
  }
  async snapshot(reset = false) {
    const result = await this.c.rpc.request("jobs.getTrackSnapshot");
    if (this.c.closed) return;
    need(
      result?.data && isUUID(result.daemon_epoch) && Number.isSafeInteger(result.cursor_seq),
      messages.unavailable,
    );
    const snapshot = result.data;
    const replace = reset || !this.stop || result.daemon_epoch !== this.cursor?.daemon_epoch;
    const next = new Map();
    let ticketNotice;
    const tickets = snapshot.tickets.flatMap((row) => {
      const { token } = row;
      const ticket = pick(row, ticketKeys);
      // Quarantine a legacy bad preview before minting a ref. Every snapshot
      // replaces the private map, so a prior decision cannot be replayed.
      if (ticket.kind === "harness.authorize") {
        try {
          need(isUUID(ticket.id) && isUUID(token) && isUUID(ticket.jobId));
          ticket.prompt = readable(ticket.prompt, limits.consent);
        } catch {
          ticketNotice = safeIssue(
            localError("有外发申请无法安全显示，已停用该审批。请取消对应对照后重新申请。"),
          );
          return [];
        }
      }
      need(isUUID(ticket.id) && isUUID(token));
      const old = replace ? null : this.tickets.get(ticket.id);
      const ref = old?.token === token ? old.ref : uuid();
      next.set(ticket.id, { ref, token, jobId: ticket.jobId });
      return [{ ...ticket, ref }];
    });
    const cursor = { daemon_epoch: result.daemon_epoch, after_seq: result.cursor_seq };
    const subscribe = !this.stop || replace;
    if (replace) {
      this.linked.clear();
      if (this.cursor) this.invalidateReads();
    }
    this.cursor = cursor;
    this.recent = snapshot.loggedThreads ?? [];
    this.c.loggedThreads = new Set([...this.linked, ...this.recent]);
    this.tickets = next;
    this.c.emit("botInbox", {
      ...pick(snapshot, [
        "loggedThreads",
        "handoffs",
        "routines",
        "skills",
        "bots",
        "blockedCount",
      ]),
      reset: replace,
      projectionId: this.projectionId,
      projectionSeq: ++this.projectionSeq,
      routes: (snapshot.routes ?? []).map((r) =>
        pick(r, [
          "id",
          "sourceId",
          "targetId",
          "sourceBot",
          "targetBot",
          "sourceShort",
          "targetShort",
          "sourceJobId",
          "targetJobId",
          "mode",
          "autoSubmit",
          "projectId",
          "revision",
          "status",
          "pending",
        ]),
      ),
      jobs: snapshot.jobs?.map(displayJob),
      projects: (snapshot.projects ?? []).map((row) =>
        pick(row, [...projectFields, "goal", "waiting"]),
      ),
      trials: snapshot.trials?.map(displayTrial) ?? [],
      tickets,
      ...(ticketNotice ? { ticketNotice } : {}),
      resident: this.c.resident === true,
      residentRepair: this.c.residentRepair === true,
    });
    if (subscribe) {
      this.stop?.();
      const source = {};
      this.source = source;
      this.stopPreview?.();
      this.stopPreview = undefined;
      if (this.c.rpc.supportsPreviews) {
        this.stopPreview = this.c.rpc.subscribe(
          "workbench.previews",
          {},
          (frame) => {
            if (
              source !== this.source ||
              this.c.closed ||
              !isUUID(frame?.jobId) ||
              !Number.isSafeInteger(frame.attempt) ||
              typeof frame.partial !== "string"
            )
              return;
            this.c.emit("botPreview", pick(frame, ["jobId", "attempt", "partial"]));
          },
          () => {},
        );
      }
      this.stop = this.c.rpc.subscribe(
        "jobs.subscribeDelta",
        cursor,
        (batch) => this.queue(() => (source === this.source ? this.delta(batch) : undefined)),
        () =>
          this.queue(() => {
            if (source === this.source) this.lost(localError(messages.unavailable));
          }),
      );
    }
  }
  async delta(batch) {
    const cursor = this.cursor;
    if (!cursor || batch.resync_required || batch.daemon_epoch !== cursor.daemon_epoch)
      return this.snapshot(true);
    if (batch.cursor_seq <= cursor.after_seq) return;
    // Events only invalidate a projection. Do not publish a partial job/ticket pair.
    let seq = cursor.after_seq;
    for (const frame of batch.events) {
      if (frame.seq <= seq) continue;
      if (frame.seq !== seq + 1) {
        const fill = await this.c.rpc.request("jobs.listEventsSince", cursor);
        if (this.c.closed) return;
        if (!fill || fill.resync_required || fill.daemon_epoch !== cursor.daemon_epoch)
          return this.snapshot(true);
        for (const event of fill.events) {
          if (event.seq <= seq) continue;
          if (event.seq !== seq + 1) return this.snapshot(true);
          seq = event.seq;
        }
        if (seq < frame.seq) return this.snapshot(true);
      } else seq = frame.seq;
    }
    return this.snapshot(seq < batch.cursor_seq);
  }
  lost(error) {
    this.invalidateReads();
    this.stopPreview?.();
    this.stopPreview = undefined;
    this.stop?.();
    this.stop = undefined;
    this.source = undefined;
    this.cursor = undefined;
    this.tickets.clear();
    this.linked.clear();
    this.recent = [];
    this.c.loggedThreads = new Set();
    if (!this.c.closed) this.c.emit("botInbox", { issue: safeIssue(error) });
  }
  pending = new Set();
  async write(a) {
    if (a.method === "workbench.manage" && agentOperations.has(a.managementOp)) {
      // A stop must reach the grant's AbortSignal even while a decision is awaiting discovery.
      const urgent = urgentControl(a);
      if (urgent) this.controlGeneration++;
      const generation = this.controlGeneration;
      const current = () =>
        need(
          !this.c.closed && !this.c.waitingForHello && generation === this.controlGeneration,
          messages[0],
        );
      const result = urgent
        ? await this.act(a)
        : await this.queue(() => {
            current();
            return this.act(a);
          }, false);
      current();
      return result;
    }
    // Keep metadata mutations ordered. A slow turn must not keep the
    // projection queue or a different job's approval/cancellation waiting.
    const job =
      a.method === "approvals.decide"
        ? this.tickets.get(a.ticketId)?.jobId
        : ["jobs.cancel", "jobs.verifyUnknownAction"].includes(a.method)
          ? a.jobId
          : undefined;
    const target = job
      ? "job:" + job
      : [
            "workbench.send",
            "workbench.submitForm",
            "workbench.proposePatch",
            "workbench.startProject",
            "workbench.confirmPlan",
            "workbench.resolveProject",
            "workbench.setProjectState",
          ].includes(a.method)
        ? a.method + ":" + a.key
        : null;
    if (!target) return this.queue(() => this.act(a), false);
    need(!this.pending.has(target), messages[0]);
    this.pending.add(target);
    try {
      return await this.act(a);
    } finally {
      this.pending.delete(target);
    }
  }
  async act(a, signal) {
    // Only the shared historical queue supplies cancellation. A tab switch never
    // interrupts another reader's request, the projection stream or a write.
    const read = (fields) => this.c.rpc.request(a.method, fields, { signal });
    let payload;
    switch (a.method) {
      case "workbench.previewImage": {
        need(this.tickets.has(a.ticketId), messages[0]);
        const row = await read(pick(a, ["ticketId", "index"]));
        need(row?.base64 && this.tickets.has(a.ticketId), messages[0]);
        return {
          imagePreview: {
            ...pick(row, ["name", "digest", "base64"]),
            index: a.index,
            ticketId: a.ticketId,
          },
        };
      }
      case "workbench.stageAttachment": {
        const file = await this.c.rpc.request(a.method, pick(a, ["key", "name", "mime", "base64"]));
        need(file?.digest && file?.id, messages[0]);
        return { ...pick(file, ["id", "name", "mime", "size", "digest"]), key: a.key };
      }
      case "workbench.getProject": {
        const row = await read({ root: a.root });
        need(
          row?.id === a.root &&
            Array.isArray(row.rows) &&
            Array.isArray(row.notes) &&
            row.rows.length <= 20 &&
            row.notes.length <= 20,
          messages[0],
        );
        return {
          project: {
            ...pick(row, [
              ...projectFields,
              "goal",
              "action",
              "issue",
              "received",
              "total",
              "plan",
            ]),
            rows: row.rows.map((r) =>
              pick(r, [
                "id",
                "role",
                "round",
                "attempt",
                "botId",
                "status",
                "delivery",
                "edgeId",
                "cardId",
                "job",
                "retained",
              ]),
            ),
            notes: row.notes.map((n) =>
              pick(n, ["round", "issue", "owner", "severity", "finding"]),
            ),
          },
        };
      }
      case "workbench.startProject":
        need(Array.isArray(a.workers), messages[0]);
        payload = {
          ...pick(a, [
            "botId",
            "goal",
            "reviewerId",
            "repo",
            "key",
            "auto",
            "check",
            "previewOnly",
            "expected",
          ]),
          workers: a.workers.map((w) => pick(w, ["botId", "files"])),
        };
        break;
      case "workbench.confirmPlan":
      case "workbench.resolveProject":
      case "workbench.setProjectState":
        payload = pick(a, ["key", "root", "revision", "choice"]);
        break;
      case "workbench.proposePatch":
        payload = pick(a, ["jobId", "repo", "base", "allowed", "check", "key"]);
        break;
      case "workbench.configureTrigger":
        payload = pick(a, [
          "sourceId",
          "targetId",
          "botId",
          "label",
          "instruction",
          "edgeId",
          "revision",
          "mode",
          "autoSubmit",
          "expectedImpact",
          "upgradeReference",
          "sourceJobId",
          "targetJobId",
        ]);
        break;
      case "workbench.submitForm":
        need(Array.isArray(a.targets), messages[0]);
        payload = {
          ...pick(a, [
            "jobId",
            "key",
            "title",
            "goal",
            "checks",
            "constraints",
            "includeResult",
            "newWork",
            "proofJobId",
          ]),
          ...(a.selection ? { selection: pick(a.selection, ["repo", "base", "allowed"]) } : {}),
          targets: a.targets.map((t) => pick(t, ["edgeId", "revision"])),
        };
        break;
      case "workbench.resolveForm":
        payload = pick(a, ["id", "accept"]);
        break;
      case "workbench.retryForm":
        payload = pick(a, ["jobId", "key"]);
        break;
      case "workbench.listRounds": {
        const page = await read(pick(a, ["cardId", "offset"]));
        need(Array.isArray(page?.rows), messages[0]);
        return {
          rounds: page.rows.map((r) =>
            pick(r, [
              "id",
              "sourceShort",
              "body",
              "state",
              "reason",
              "roundNo",
              "jobId",
              "attempt",
              "status",
              "reply",
              "tickets",
              "proofJobId",
              "proofSummary",
              "budget",
              "retryable",
              "canProposePatch",
            ]),
          ),
          more: page.more,
          offset: a.offset,
          cardId: a.cardId,
        };
      }
      case "workbench.manage":
        need(
          [
            "status",
            "enable",
            "allow",
            "revoke",
            "resolve",
            "previewTriggerChange",
            "previewCancel",
            "previewRemoval",
            "remove",
            "planCleanup",
            "confirmCleanup",
          ].includes(a.managementOp) &&
            typeof a.data === "string" &&
            a.data.length <= 8192,
          messages[0],
        );
        payload = { op: a.managementOp, data: a.data };
        break;
      case "workbench.createCard":
        payload = pick(a, ["botId", "generation", "key", "kind", "label", "instruction"]);
        break;
      case "workbench.updateCard":
        payload = pick(a, ["botId", "generation", "cardId", "cardVersion", "label", "instruction"]);
        break;
      case "workbench.create":
        payload = pick(a, ["key", "name", "provider", "model", "waveform", "color", "role"]);
        break;
      case "workbench.rename":
        payload = pick(a, ["botId", "name"]);
        break;
      case "workbench.reconnect":
        payload = pick(a, ["botId", "generation"]);
        break;
      case "workbench.track": {
        const page = await read(pick(a, ["botId", "afterId", "anchorId", "revision", "limit"]));
        need(Array.isArray(page?.jobs) && Number.isSafeInteger(page.revision), messages[0]);
        return {
          track: {
            jobs: page.jobs.map(displayJob),
            revision: page.revision,
            afterId: page.afterId,
          },
        };
      }
      case "workbench.search": {
        const rows = await read({ query: a.query });
        need(Array.isArray(rows), messages[0]);
        return {
          matches: rows.map((row) =>
            pick(row, [
              "botId",
              "id",
              "shortId",
              "name",
              "status",
              "trialId",
              "trialRound",
              "variant",
              "latestJobId",
              "roundNo",
              "instruction",
              "cardRevision",
            ]),
          ),
        };
      }
      case "workbench.move":
        payload = pick(a, ["botId", "jobId", "beforeId", "revision"]);
        break;
      case "workbench.link":
        payload = pick(a, ["upstream", "downstream", "remove"]);
        break;
      case "workbench.reorder":
        payload = pick(a, ["ids", "expected_order"]);
        break;
      case "workbench.send":
        payload = pick(a, [
          "botId",
          "prompt",
          "key",
          "previous",
          "cardVersion",
          "cardId",
          "generation",
          "thinking_level",
          "bodyOnly",
          "attachmentIds",
        ]);
        break;
      case "workbench.preferences":
        payload = pick(a, ["root"]);
        break;
      case "workbench.info": {
        const info = await read({ botId: a.botId });
        need(info, messages.unavailable);
        return { info: pick(info, ["root", "folder"]) };
      }
      case "workbench.history": {
        const rows = await read(pick(a, ["jobId", "beforeId"]));
        need(Array.isArray(rows), messages[0]);
        return {
          history: rows.map((row) =>
            pick(row, ["id", "shortId", "message", "reply", "model", "provider", "thinking_level"]),
          ),
        };
      }
      case "bots.create":
      case "bots.update":
        payload = {
          name: a.name,
          slug: a.slug,
          provider: a.provider,
          model: a.model,
          files: a.files,
          sandbox: a.sandbox,
          controlled: a.controlled,
          thinking_level: a.thinking_level,
          fanout: a.fanout,
        };
        if (a.method === "bots.update")
          Object.assign(payload, { id: a.botId, generation: a.generation });
        break;
      case "bots.updateUiSynth": {
        const { op: _op, method: _method, requestId: _request, botId, ...appearance } = a;
        const keys = Object.keys(appearance);
        need(
          isUUID(botId) &&
            keys.length > 0 &&
            keys.every((k) => ["waveform", "track_order", "color"].includes(k)),
          messages[0],
        );
        payload = { botId, ...appearance };
        break;
      }
      case "bots.setEvoEnabled":
      case "harness.startTrial": {
        const { op: _op, method: _method, requestId: _request, ...fields } = a;
        need(isUUID(fields.botId), messages[0]);
        // Keep extra keys intact for the daemon's strict rejection.
        payload = fields;
        break;
      }
      case "harness.cancelTrial":
        need(isUUID(a.trialId), messages[0]);
        payload = { trialId: a.trialId };
        break;
      case "harness.listTrials": {
        need(isUUID(a.botId) && (a.beforeId === undefined || isUUID(a.beforeId)), messages[0]);
        const list = await read({
          botId: a.botId,
          beforeId: a.beforeId,
          limit: 32,
        });
        need(Array.isArray(list) && list.every((t) => t.botId === a.botId), messages[0]);
        return { trialHistory: list.map(displayTrial) };
      }
      case "harness.getTrial": {
        need(isUUID(a.trialId), messages[0]);
        const report = await read({ trialId: a.trialId });
        need(report?.id === a.trialId && Array.isArray(report.variants), messages[0]);
        return { trial: displayReport(report) };
      }
      case "bots.setStatus":
        need(isUUID(a.botId) && ["active", "paused", "archived"].includes(a.status), messages[0]);
        payload = { botId: a.botId, generation: a.generation, status: a.status };
        break;
      case "bots.setAutoTrigger":
        payload = {
          botId: a.botId,
          generation: a.generation,
          enabled: a.enabled,
          queued_job_policy: a.queued_job_policy,
        };
        break;
      case "routines.upsert":
        payload = {
          botId: a.botId,
          generation: a.generation,
          name: a.name,
          enabled: a.enabled,
          trigger_type: a.trigger_type,
          expression: a.expression,
          timezone: a.timezone,
          missed_run_policy: a.missed_run_policy,
          prompt: a.prompt,
          skillId: a.skillId,
          supersedes: a.supersedes,
          id: a.id,
        };
        break;
      case "routines.setEnabled":
        payload = { id: a.id, enabled: a.enabled };
        break;
      case "routines.triggerNow":
        payload = { id: a.id, key: a.key };
        break;
      case "memory.propose":
        payload = { jobId: a.jobId, addition: a.addition };
        break;
      case "skills.extractFromJob": {
        const draft = await read({ jobId: a.jobId });
        need(draft, messages[0]);
        return { draft };
      }
      case "skills.save":
        payload = {
          jobId: a.jobId,
          title: a.title,
          steps: a.steps,
          required_tools: a.required_tools,
        };
        break;
      case "daemon.setResident":
        need(typeof a.enabled === "boolean" && this.c.setResident, messages.unavailable);
        await this.c.setResident(a.enabled);
        return;
      case "jobs.get": {
        need(isUUID(a.jobId), messages[0]);
        const detail = await read({ jobId: a.jobId });
        need(detail?.job?.id === a.jobId && Array.isArray(detail.actions), messages[0]);
        return {
          detail: {
            job: displayJob(detail.job),
            actions: detail.actions.map((a) =>
              pick(a, ["kind", "status", "attempt", "receipt", "preview"]),
            ),
            roomId: existingRoom(this.c, detail.job),
          },
        };
      }
      case "jobs.list": {
        need(a.beforeId === undefined || isUUID(a.beforeId), messages[0]);
        const page = await read({
          beforeId: a.beforeId,
          ...(a.botId ? { botId: a.botId } : {}),
          blocked: a.blocked === true,
          limit: 32,
        });
        need(Array.isArray(page?.jobs), messages[0]);
        return { page: { jobs: page.jobs.map(displayJob), beforeId: page.beforeId } };
      }
      case "jobs.dispatchCode":
        payload = { botId: a.botId, repo: a.repo, key: a.key, check: a.check };
        break;
      case "jobs.handoff":
        payload = {
          botId: a.botId,
          parentId: a.parentId,
          prompt: a.prompt,
          key: a.key,
          requested: a.requested,
        };
        break;
      case "jobs.grantCli":
        payload = { jobId: a.jobId };
        break;
      case "jobs.dispatch":
        need(isUUID(a.key) && isUUID(a.botId));
        payload = { botId: a.botId, prompt: a.prompt, key: a.key, depth: 0 };
        break;
      case "jobs.cancel":
        payload = pick(a, ["jobId", "includeIndependent", "expected"]);
        break;
      case "jobs.verifyUnknownAction":
        payload = { jobId: a.jobId, actionId: a.actionId, attempt: a.attempt, choice: a.choice };
        break;
      case "approvals.decide": {
        const ticket = this.tickets.get(a.ticketId);
        need(ticket && ticket.ref === a.ref, messages[1]);
        payload = { ticketId: a.ticketId, token: ticket.token, decision: a.decision };
        break;
      }
      default:
        throw localError(messages[0]);
    }
    const result = await this.c.rpc.request(a.method, payload);
    if (formMethods.has(a.method) && result?.ok === false)
      return { rejected: knownMessage(messages, result.issue) };
    need(result?.ok === true, knownMessage(messages, result?.issue));
    if (a.method === "workbench.manage") {
      const data = JSON.parse(result.id);
      if (a.managementOp === "previewTriggerChange") {
        const counts = ["jobs", "pending", "tickets", "unknown", "actions", "outputs"];
        need(
          /^[a-f0-9]{64}$/.test(data.digest) &&
            counts.every((k) => Number.isSafeInteger(data[k]) && data[k] >= 0),
          messages[0],
        );
        return { management: pick(data, ["digest", ...counts]) };
      }
      if (a.managementOp === "previewCancel")
        return {
          management: pick(data, [
            "jobId",
            "ordinary",
            "independent",
            "otherBots",
            "totalOthers",
            "digest",
          ]),
        };
      if (a.managementOp === "previewRemoval")
        return {
          management: pick(data, [
            "digest",
            "jobs",
            "edges",
            "routines",
            "projects",
            "pending",
            "unknown",
          ]),
        };
      if (a.managementOp === "planCleanup")
        return {
          management: {
            digest: data.digest,
            challenge: data.challenge,
            action: data.action,
            items: data.items.map((i) => pick(i, ["id", "label", "blocked"])),
          },
        };
      if (a.managementOp === "confirmCleanup")
        return { management: pick(data, ["processed", "retained", "blocked", "unresolved"]) };
      if (a.managementOp === "remove") return { management: {} };
      return {
        management: {
          enabled: data.enabled === true,
          sessions: data.sessions.map((s) =>
            pick(s, ["id", "code", "active", "expiresAt", "scopes", "remaining", "botIds", "repo"]),
          ),
          requests: data.requests.map((r) => pick(r, ["id", "title", "detail"])),
        },
      };
    }
    // An unrelated or malformed success must never release a pending operation.
    if (projectDecisions.has(a.method) || a.method === "workbench.resolveForm")
      need(
        isUUID(result.id) && result.id === (a.method === "workbench.resolveForm" ? a.id : a.root),
        messages[0],
      );
    if (a.method === "workbench.startProject" && a.previewOnly !== true)
      need(isUUID(result.id), messages[0]);
    if (a.method === "workbench.startProject" && a.previewOnly === true) {
      if (isUUID(result.id)) return result.id;
      need(/^[a-f0-9]{64}$/u.test(result.preflight?.pin), messages[0]);
      return {
        preflight: pick(result.preflight, [
          "pin",
          "branch",
          "baseLabel",
          "reviewChars",
          "reviewFixed",
          "reviewReserve",
          "reviewAfterRepair",
          "bytes",
          "limit",
          "first",
          "oneFix",
          "allFix",
          "sends",
        ]),
      };
    }
    return result.id;
  }
}
export function openBots(c) {
  if (!c.rpc.supportsBots || connections.has(c)) return;
  const inbox = new Inbox(c);
  connections.set(c, inbox);
  c.extra.add(() => {
    inbox.controlGeneration++;
    inbox.stop?.();
    inbox.stopPreview?.();
    inbox.stop = undefined;
    inbox.stopPreview = undefined;
    inbox.source = undefined;
    inbox.reads.close();
  });
  return inbox.refresh(true);
}
export function refreshBots(c) {
  const inbox = connections.get(c);
  if (!inbox || c.closed || c.waitingForHello || !c.rpc?.supportsBots) return;
  return inbox.refresh();
}
const remoteMethods = new Set([
  "remote.getStatus",
  "remote.createPairSession",
  "remote.listDevices",
  "remote.revokeDevice",
]);
const remoteIssues = {
  policy: "本机管理策略不允许远程审批。",
  network: "当前无法核实 Tailscale 私网。请检查 Mac 客户端和网络。",
  bind: "无法锁定私网接口，请核对 Tailscale 或端口占用。",
  certificate: "无法取得私网证书，请检查 MagicDNS、HTTPS 和证书权限。",
  request: "远程审批状态已变化，请刷新后再试。",
  pair: "配对已失效或设备已满，请刷新设备列表。",
  unavailable: messages.unavailable,
};
const preflightStageIds = ["client", "connection", "certificate", "activation"];
const preflightStageStatuses = new Set(["passed", "blocked", "pending", "unchecked"]);
const preflightCodes = new Set([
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
const preflightStageLabels = {
  client: "客户端与签名",
  connection: "连接与私网接口",
  certificate: "域名与证书条件",
  activation: "开启后核验",
};
const preflightStatusLabels = {
  passed: "已通过",
  blocked: "阻断",
  pending: "待开启验证",
  unchecked: "未检查",
};
const preflightMessages = {
  ready_to_enable: "客户端、连接与域名条件已通过只读检查。证书签发和接口绑定将在明确开启后验证。",
  client_verified: "已核实官方 Tailscale 客户端位置、真实文件身份与签名。",
  connection_verified: "已核实客户端运行在线、唯一私网 IPv4 地址和匹配 utun 接口。",
  cert_pending_enable:
    "域名与 CertDomains 条件已可核实；证书签发待开启验证（签发时完整域名会进入公开证书透明度日志）。",
  activation_pending_enable: "待明确开启后申请证书、核验辅助程序、绑定精确 utun 接口并生成配对码。",
  stage_unchecked: "因前序阶段未通过，本阶段未检查。",
  policy_denied: "本机管理策略不允许远程审批，未执行环境检查。",
  unsupported_platform: "当前系统不是 macOS，无法执行本机 Tailscale 环境检查。",
  client_missing:
    "未在 /Applications/Tailscale.app 找到受支持的官方客户端（不会从 PATH 查找替代程序）。",
  client_invalid: "Tailscale 客户端路径不是安全的真实普通文件，或存在符号链接及不安全写权限。",
  client_signature_failed: "Tailscale 客户端未通过官方开发者签名校验。",
  client_signature_timeout: "校验 Tailscale 客户端签名超时，请复查。",
  client_changed: "检查期间客户端文件发生变化，已中止本次检查。",
  status_timeout: "读取 Tailscale 状态超时，请确认客户端响应正常后复查。",
  status_failed: "无法读取 Tailscale 运行状态，请检查客户端是否正常运行。",
  status_invalid: "Tailscale 返回的状态信息无法核实。",
  needs_login: "Tailscale 尚未登录，请先在官方客户端完成登录。",
  client_stopped: "Tailscale 客户端当前未运行或已断开连接。",
  node_offline: "当前节点处于离线或失联状态，请检查网络连接。",
  node_expired: "当前节点授权已过期，请在官方客户端重新登录。",
  no_ipv4: "未获取到有效的 Tailscale 私网 IPv4 地址（100.64.0.0/10）。",
  address_conflict: "检测到多个 Tailscale 私网 IPv4 地址，存在地址冲突。",
  interface_missing: "未找到承载该私网 IPv4 地址的 utun 接口。",
  interface_conflict: "该私网 IPv4 地址匹配多个网络接口，存在接口冲突。",
  interface_invalid: "该私网 IPv4 地址未绑定在受支持的外部 utun 接口上。",
  dns_missing: "未检测到有效的 MagicDNS 设备域名（*.ts.net）。",
  cert_domain_missing: "当前域名未出现在 CertDomains 中，请检查 MagicDNS 与 HTTPS 设置。",
};
function displayPreflight(raw) {
  need(
    raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw.status === "blocked" || raw.status === "pending") &&
      preflightCodes.has(raw.code) &&
      Number.isSafeInteger(raw.checkedAt) &&
      raw.checkedAt >= 0 &&
      Array.isArray(raw.stages) &&
      raw.stages.length === preflightStageIds.length,
    failed,
  );
  if (raw.blockedStage !== undefined) {
    need(preflightStageIds.includes(raw.blockedStage) && raw.status === "blocked", failed);
  }
  const stages = raw.stages.map((stage, i) => {
    const id = preflightStageIds[i];
    need(
      stage &&
        typeof stage === "object" &&
        !Array.isArray(stage) &&
        stage.id === id &&
        preflightStageStatuses.has(stage.status) &&
        preflightCodes.has(stage.code),
      failed,
    );
    return {
      id,
      label: preflightStageLabels[id],
      status: stage.status,
      statusLabel: preflightStatusLabels[stage.status],
      code: stage.code,
      detail: preflightMessages[stage.code],
    };
  });
  if (raw.status === "pending") {
    need(raw.code === "ready_to_enable" && raw.blockedStage === undefined, failed);
    need(
      stages[0].status === "passed" &&
        stages[1].status === "passed" &&
        stages[2].status === "pending" &&
        stages[3].status === "pending",
      failed,
    );
  } else if (raw.blockedStage !== undefined) {
    const idx = preflightStageIds.indexOf(raw.blockedStage);
    need(stages[idx].status === "blocked" && stages[idx].code === raw.code, failed);
    for (let i = 0; i < idx; i++) need(stages[i].status === "passed", failed);
    for (let i = idx + 1; i < stages.length; i++) need(stages[i].status === "unchecked", failed);
  } else {
    need(
      raw.code === "policy_denied" && stages.every((stage) => stage.status === "unchecked"),
      failed,
    );
  }
  const result = {
    status: raw.status,
    code: raw.code,
    detail: preflightMessages[raw.code],
    checkedAt: raw.checkedAt,
    stages,
  };
  if (raw.blockedStage !== undefined) {
    result.blockedStage = raw.blockedStage;
    result.blockedLabel = preflightStageLabels[raw.blockedStage];
  }
  return result;
}
async function manageRemote(c, a) {
  const { op: _op, method, requestId: _id, ...payload } = a;
  const keys = Object.keys(payload);
  const inspecting = method === "remote.getStatus" && keys.length === 1 && payload.inspect === true;
  need(
    method === "remote.revokeDevice"
      ? keys.length === 1 && (payload.all === true || isUUID(payload.deviceId))
      : keys.length === 0 ||
          inspecting ||
          (method === "remote.createPairSession" && keys.length === 1 && payload.enable === true),
    messages[0],
  );
  const result = await c.rpc.request(method, payload);
  need(
    result?.ok === true && typeof result.enabled === "boolean",
    knownMessage(remoteIssues, result?.issue),
  );
  const { enabled, origin, pairExpiresAt, devices, pair, problem, preflight } = result;
  const validatedPreflight = inspecting ? displayPreflight(preflight) : undefined;
  if (!enabled)
    return {
      enabled,
      devices: [],
      notice:
        typeof problem === "string" && Object.hasOwn(remoteIssues, problem)
          ? remoteIssues[problem]
          : "",
      ...(validatedPreflight ? { preflight: validatedPreflight } : {}),
    };
  need(privateOrigin(origin), failed);
  const now = Date.now();
  const display = { enabled, origin };
  if (validatedPreflight) display.preflight = validatedPreflight;
  if (pairExpiresAt !== undefined) {
    need(Number.isSafeInteger(pairExpiresAt) && pairExpiresAt <= now + pairLifetime, failed);
    display.pairExpiresAt = pairExpiresAt;
  }
  if (method === "remote.createPairSession") {
    need(
      issuedCode(pair?.code) &&
        pairExpiresAt > now &&
        Number.isSafeInteger(pairExpiresAt) &&
        pair.expiresAt === pairExpiresAt,
      remoteIssues.pair,
    );
    display.code = pair.code;
  }
  if (method !== "remote.getStatus") {
    need(Array.isArray(devices) && devices.length <= deviceLimit, failed);
    display.devices = devices.map(({ id, name, createdAt, expiresAt }) => {
      need(
        isUUID(id) &&
          ["iPhone", "iPad", "Android", "移动设备"].includes(name) &&
          Number.isSafeInteger(createdAt) &&
          Number.isSafeInteger(expiresAt) &&
          expiresAt > createdAt &&
          expiresAt - createdAt <= deviceLifetime,
        failed,
      );
      return { id, name, createdAt, expiresAt };
    });
  }
  return display;
}
export async function handleBot(c, a) {
  const inbox = connections.get(c);
  if (!isUUID(a.requestId)) return;
  // Certificate acquisition must never stall approval deltas or a local stop.
  if (remoteMethods.has(a.method)) {
    let remote, issue;
    try {
      need(inbox && !c.closed && !c.waitingForHello, messages.unavailable);
      remote = await manageRemote(c, a);
    } catch (error) {
      issue = safeIssue(error);
    }
    if (!c.closed) c.emit("botResult", { requestId: a.requestId, remote, issue });
    return;
  }
  let id, issue;
  const form = formMethods.has(a.method) ? { writeState: "unknown" } : undefined;
  try {
    need(inbox && !c.waitingForHello, messages.unavailable);
    if (a.method === "refresh") {
      await inbox.refresh();
    } else if (historical.has(a.method)) {
      need(a.priority === undefined || typeof a.priority === "boolean", messages[0]);
      const priority =
        typeof a.priority === "boolean" ? a.priority : a.method !== "workbench.track";
      const key = JSON.stringify(
        a,
        Object.keys(a)
          .filter((k) => k !== "requestId" && k !== "priority")
          .sort(),
      );
      id = await inbox.reads.run(key, (signal) => inbox.act(a, signal), { priority });
    } else id = await inbox.write(a);
    if (form) {
      if (id?.rejected) {
        form.writeState = "rejected";
        issue = id.rejected;
        id = undefined;
      } else if (isUUID(id)) form.writeState = "committed";
      else if (id?.preflight) form.writeState = "preview";
    }
  } catch (error) {
    issue = safeIssue(error);
  }
  if (
    !historical.has(a.method) &&
    // previewOnly may have recovered a committed key. Skip only a proven dry run.
    form?.writeState !== "preview" &&
    a.method !== "workbench.stageAttachment" &&
    (a.method !== "workbench.manage" ||
      ["resolve", "remove", "confirmCleanup"].includes(a.managementOp)) &&
    a.method !== "refresh" &&
    inbox &&
    !c.waitingForHello
  ) {
    try {
      // A snapshot already in flight could predate the commit.
      await inbox.queue(async () => {
        // Reserve a floor even on read failure. The old snapshot cannot prove this write.
        if (form)
          Object.assign(form, {
            projectionId: inbox.projectionId,
            projectionSeq: inbox.projectionSeq + 1,
          });
        await inbox.snapshot();
      });
    } catch (error) {
      issue ??= safeIssue(error);
    }
  }
  if (c.closed) return;
  c.emit("botResult", {
    requestId: a.requestId,
    ...form,
    ...(id?.management ||
    id?.preflight ||
    id?.project ||
    id?.imagePreview ||
    id?.digest ||
    id?.rounds ||
    id?.track ||
    id?.matches ||
    id?.info ||
    id?.history ||
    id?.draft ||
    id?.detail ||
    id?.page ||
    id?.trial ||
    id?.trialHistory
      ? id
      : { id }),
    ...(a.method === "workbench.stageAttachment" && isUUID(a.key) ? { key: a.key } : {}),
    issue,
  });
}
