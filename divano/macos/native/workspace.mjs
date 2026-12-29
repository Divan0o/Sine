import {
  contactKey,
  directory,
  rememberVisit,
  resolveDraftProject,
  roomContactMeta,
} from "./contacts.mjs";
import { DesktopStore, safeIssue, need, digest, uuid } from "./store.mjs";
import { catalog, peers, quotas, preferred, authLink } from "./catalog.mjs";
import {
  titleOf,
  threads,
  viewOf,
  packets,
  portrait,
  sameThread,
  controlStatus,
  runFor,
  indexProjection,
  acknowledgedUnverified,
  finished,
  isReadOnlyRoom,
} from "./timeline.mjs";
import { primaryBotId } from "../../../packages/client-runtime/src/divano/profiles.ts";
import { chatChoice } from "../../../packages/client-runtime/src/divano/direct.ts";
import { presets } from "../../../packages/client-runtime/src/divano/presets.ts";
import { examples } from "../../../packages/client-runtime/src/divano/playbooks.ts";
import { contextBadges, memberRouteSnapshots } from "./context.mjs";
import { ArchiveQueue } from "./archive.mjs";
import { checkRunlog } from "./bots.mjs";
import { finishCheck } from "./checks.mjs";
import { goalActors, goalsFor, rememberGoalAccount } from "./goals.mjs";
import { handle } from "./actions.mjs";
import { isUUID, normalizeRoute } from "./proposal.mjs";

function controlChecks(c, threadId) {
  // Normal reads should never rescan the whole history looking for a receipt.
  const id = c.controlRooms.get(threadId);
  const room = id && c.store.room(id);
  if (!room || isReadOnlyRoom(room, c.store.environment)) return [];
  const checks = [];
  function include(control, type) {
    if (!control?.commandId || control.confirmed || control.checking || checks.length >= 16) return;
    checks.push({ commandId: control.commandId, type });
  }
  const projected = c.projected.get(threadId);
  for (const p of packets(room)) {
    if (p.threadId !== threadId || finished.has(p.receipt?.status)) continue;
    include(p.stop ?? p.retryStop, "run.interrupt");
    for (const [request, answer] of Object.entries(p.answers ?? {}).reverse()) {
      if (
        projected &&
        !projected.runtimeRequests.some((r) => r.id === request && r.status === "pending")
      )
        continue;
      include(answer, "runtime-request.respond");
    }
  }
  return checks;
}

function reconcileControls(c, p, run, checks, projection) {
  let changed = false;
  function retry(control, type) {
    if (
      !control?.commandId ||
      control.runId !== run.id ||
      control.confirmed ||
      c.submitting.has(control.commandId)
    )
      return;
    const matches = (r) => r.commandId === control.commandId && r.type === type;
    const status = control.checking
      ? "missing"
      : checks.some(matches)
        ? controlStatus(projection, control.commandId, type)
        : "unknown";
    if (status === "missing" && control.retryToken) return;
    if (control.retryToken) {
      delete control.retryToken;
      changed = true;
    }
    if (status === "accepted") {
      control.confirmed = true;
      changed = true;
    }
    if (status !== "missing" && status !== "rejected") return;
    // Preserve the idempotency key if delivery could race the read. Rejected
    // commands have a terminal receipt, so a new decision needs its own ID.
    changed = true;
    return {
      runId: run.id,
      retryToken: uuid(),
      ...(status === "missing" && !control.checking ? { commandId: control.commandId } : {}),
    };
  }
  const stop = retry(p.stop ?? p.retryStop, "run.interrupt");
  if (stop) {
    p.retryStop = stop;
    delete p.stop;
  } else if (p.retryStop && !p.retryStop.retryToken) {
    p.stop = p.retryStop;
    delete p.retryStop;
  }
  for (const [id, answer] of Object.entries(p.answers ?? {})) {
    const restored = retry(answer, "runtime-request.respond");
    if (restored) p.answers[id] = restored;
  }
  return changed;
}

function projectionMetaSig(pr) {
  if (!pr) return "";
  const t = pr.thread;
  const parts = [
    t?.id,
    t?.projectId,
    t?.providerInstanceId,
    t?.worktreePath,
    t?.runtimeMode,
    t?.modelSelection?.instanceId,
    t?.modelSelection?.model,
    t?.activeProviderThreadId,
    t?.deletedAt,
    t?.archivedAt,
    t?.updatedAt?.toJSON?.() ?? t?.updatedAt,
  ];
  const runs = pr.runs ?? [];
  parts.push("R", runs.length);
  for (const r of runs) {
    parts.push(
      r.id,
      r.status,
      r.userMessageId,
      r.providerInstanceId,
      r.providerThreadId,
      r.threadId,
      r.modelSelection?.model,
      r.completedAt?.toJSON?.() ?? r.completedAt,
      r.error?.message,
    );
  }
  const reqs = pr.runtimeRequests ?? [];
  parts.push("Q", reqs.length);
  for (const q of reqs) {
    parts.push(q.id, q.status, q.nodeId, q.providerTurnId, q.responseCapability?.type);
  }
  const items = pr.turnItems ?? [];
  parts.push("I", items.length);
  for (const it of items) {
    if (it.type === "approval_request" || it.type === "user_input_request") {
      parts.push(
        it.id,
        it.type,
        it.runId,
        it.threadId,
        it.requestId,
        it.nodeId,
        it.providerTurnId,
        it.status,
      );
    }
  }
  const pts = pr.providerThreads ?? [];
  parts.push("P", pts.length);
  for (const pt of pts) {
    parts.push(pt.id, pt.goal ? 1 : 0, pt.goal?.status);
  }
  return JSON.stringify(parts);
}

function hasDynamicGoal(room, projected) {
  for (const p of packets(room)) {
    if (p.control) return true;
    if (p.to === "api") continue;
    const pr = projected.get(p.threadId);
    if (pr?.providerThreads?.some((t) => t.goal)) return true;
  }
  return false;
}

function makeRoomSummary(c, room, view, hasDraft) {
  const person = room.direct ? room.agents[0] : null;
  return {
    id: room.id,
    title: titleOf(room, 100),
    time: view.time,
    archived: room.archived,
    readonly: isReadOnlyRoom(room, c.store.environment),
    pinned: !!room.pinned,
    private: !!room.private,
    excluded: !!room.excluded,
    state: view.state,
    pending: view.pending,
    active: view.activeCount,
    openGoals: view.openGoals,
    unresolved: view.unresolved,
    uncertain: view.uncertain,
    summary: view.summary,
    draft: hasDraft || room.legacyDraft === true,
    project: room.projectName,
    group: !room.direct,
    contact: contactKey(c, room),
    provisional: !!room.provisional,
    assistant: person?.id ?? "",
    ...(person ? portrait(person) : {}),
  };
}

function buildPublishRoomEntry(c, room, view, summary, summaryJson, contactMeta, contactMetaJson) {
  const roomThreads = threads(room).map((tid) => {
    const ref = c.projected.get(tid);
    return {
      tid,
      ref,
      sig: projectionMetaSig(ref),
      stale: c.stale.has(tid),
      hydrating: c.hydrating.has(tid),
      verifiedAt: c.verifiedAt.get(tid),
    };
  });
  const allPackets = packets(room);
  const messageIds = allPackets.length <= 500 ? new Set(allPackets.map((p) => p.messageId)) : null;
  return {
    id: room.id,
    summary,
    summaryJson,
    legacyDraft: room.legacyDraft === true,
    contactMeta,
    contactMetaJson,
    owners: view.owners.map((o) => ({ ...o })),
    threads: roomThreads,
    messageIds,
  };
}

function isPublishEntryFresh(c, entry, dirtyRoomIds, changedActive) {
  if (entry.dynamicGoal) return false;
  if (dirtyRoomIds.has(entry.id)) return false;
  if (changedActive) {
    if (!entry.messageIds) return false;
    for (const mid of changedActive) {
      if (entry.messageIds.has(mid)) return false;
    }
  }
  for (const snap of entry.threads) {
    const ref = c.projected.get(snap.tid);
    if (ref !== snap.ref) return false;
    if (ref && projectionMetaSig(ref) !== snap.sig) return false;
    if (c.stale.has(snap.tid) !== snap.stale) return false;
    if (c.hydrating.has(snap.tid) !== snap.hydrating) return false;
    if (c.verifiedAt.get(snap.tid) !== snap.verifiedAt) return false;
  }
  return true;
}

function readPublishSnapshot(c, roomOrder) {
  return {
    roomOrder,
    draftFlags: c.store.listDraftFlags(),
    blankDraft: c.store.get("draft:"),
    contactPrefs: new Map(c.store.listEntries("contact:")),
    assistants: c.assistants(),
    unbound: c.store.get("unbound", []),
    primaryChoice: c.store.get("primaryChoice"),
    settingCodex: c.store.get("divano:setting:codex"),
    settingAg: c.store.get("divano:setting:antigravity"),
    teams: c.store.list("team:"),
    grants: c.store.list("grant:"),
    oldDrafts: c.store.list("oldDraft:"),
    migration: c.store.get("migration"),
  };
}

export class Workspace {
  selected = "";
  editing = null;
  unsavedDrafts = new Set();
  closed = false;
  loaded = false;
  waitingForHello = false;
  profiles = [];
  archive = { enabled: false };
  archivePreview = false;
  projects = new Map();
  projected = new Map();
  active = new Set();
  reads = new Map();
  handled = new Set();
  submitting = new Set();
  controlRooms = new Map();
  watched = new Map();
  auth = new Map();
  timeouts = new Map();
  readsInProgress = new Map();
  stale = new Set();
  verifiedAt = new Map();
  hydrating = new Set();
  reading = new Set();
  online = true;
  checking = new Map();
  droppedSubscriptions = new Set();
  extra = new Set();
  _lastDispatchReceipt = null;
  constructor({ home, rpc, emit, summary, lost, read }) {
    this.home = home;
    this.rpc = rpc;
    this.workbenchOnly = rpc.supportsBots === true;
    this.summary = summary;
    this.read = read;
    this.emit = (event, data) => {
      if (!this.closed) emit(event, data);
    };
    this.fail = () => {
      this.editing = null;
      if (!this.closed) lost();
    };
    this.queue = new ArchiveQueue(this);
  }
  async open({ waitForHello = false } = {}) {
    this.waitingForHello = waitForHello === true;
    this.cfg = await this.rpc.request("server.getConfig");
    const env = this.cfg.environment.environmentId;
    need(env, "无法确认本机环境。");
    if (!this.workbenchOnly)
      this.scratch = (await this.rpc.request("projects.ensureScratch")).projectId;
    need(!this.closed);
    this.store = new DesktopStore(this.home, env, this.read);
    if (this.workbenchOnly) {
      // The old room store is an archive. Do not recover, watch or replay its operations.
      this.extra.add(
        this.rpc.subscribe(
          "subscribeServerConfig",
          { omitKeybindings: true, workspaceSnapshotsOnDemand: true },
          () => this.later("settings", 230, () => this.refreshConfig()),
          this.fail,
        ),
      );
      this.loaded = true;
      this.publish();
      return this;
    }
    this.restoreInterrupted();
    this.selected = this.store.get("selected", "");
    if (!this.store.room(this.selected)) this.selected = "";
    await new Promise((ok, reject) => {
      const timer = setTimeout(() => reject(new Error("项目列表未就绪。")), 18000);
      const sub = this.rpc.subscribe(
        "orchestration.subscribeShell",
        {},
        (event) => {
          if (this.closed) return;
          if (event.kind === "snapshot") {
            // Repository metadata enrichment carries a partial set, never replace the catalog with it.
            if (event.resolvedRepositoryIdentityRoots !== undefined) return;
            this.projects.clear();
            for (const p of event.snapshot.projects) this.project(p);
            clearTimeout(timer);
            ok();
          } else if (event.kind === "project.updated") this.project(event.project);
          else if (event.kind === "project.removed") this.projects.delete(event.projectId);
          else if (event.kind === "snapshot-required") {
            this.fail();
            return;
          } else if (event.kind.startsWith("thread.")) {
            const id = event.thread?.id ?? event.threadId;
            if (
              id &&
              (this.projected.has(id) ||
                this.watched.has(id) ||
                this.rooms().some((r) => threads(r).includes(id)))
            )
              this.dirty(id);
            return;
          }
          if (this.loaded) this.publish();
        },
        () => {
          clearTimeout(timer);
          reject(new Error("无法读取项目列表。"));
          this.fail();
        },
      );
      this.extra.add(sub);
    });
    need(!this.closed);
    this.extra.add(
      this.rpc.subscribe(
        "subscribeServerConfig",
        { omitKeybindings: true, workspaceSnapshotsOnDemand: true },
        () => this.later("settings", 230, () => this.refreshConfig()),
        this.fail,
      ),
    );
    const rooms = this.rooms().filter((r) => r.environmentId === env);
    // First paint never waits on a long archive. Prioritize the last task and unfinished receipts.
    const list = [
      ...new Set([
        ...rooms
          .filter((r) => r.id === this.selected)
          .flatMap(threads)
          .reverse(),
        ...rooms
          .filter((r) => !r.archived && !isReadOnlyRoom(r))
          .flatMap((r) =>
            packets(r)
              .filter(
                (p) =>
                  p.to !== "api" &&
                  (p.state !== "sent" || p.receipt?.status === "active" || p.control),
              )
              .map((p) => p.threadId),
          ),
        ...rooms.flatMap(threads),
      ]),
    ];
    this.hydrating = new Set(list);
    const read = async (id) => {
      try {
        await this.fetchThread(id);
      } catch {
        /* stale markers are rendered instead */
      } finally {
        this.hydrating.delete(id);
      }
    };
    await Promise.all(list.splice(0, 5).map(read));
    need(!this.closed);
    this.loaded = true;
    this.recover(this.pendingThreads(), true);
    if (list.length)
      this.later("history", 0, async () => {
        while (list.length && !this.closed) {
          const group = list.splice(0, 5);
          await Promise.all(group.map(read));
          if (this.closed) return;
          const pending = new Set(this.pendingThreads());
          this.recover(
            group.filter((id) => pending.has(id)),
            true,
          );
          this.publish();
        }
      });
    this.tick = setInterval(() => this.maintain(), 30000);
    this.tick.unref();
    this.publish();
    this.later("boot", 100, () => this.refreshModels());
    return this;
  }
  restoreInterrupted() {
    this.controlRooms.clear();
    for (const r of this.rooms()) {
      if (isReadOnlyRoom(r, this.store.environment)) continue;
      let changed = false;
      for (const p of packets(r)) {
        if ((p.stop || p.retryStop || p.answers) && !finished.has(p.receipt?.status))
          this.controlRooms.set(p.threadId, r.id);
        if (p.state === "pending") {
          p.state = "unknown";
          changed = true;
        }
      }
      for (const row of r.local ?? [])
        if (row.localToken) {
          row.state = "failed";
          row.body = "上次检查已中断，需要时请重新检查。";
          delete row.localToken;
          changed = true;
        }
      if (changed) this.store.save(r);
    }
  }
  maintain() {
    if (this.closed) return;
    for (const [token, it] of this.reads)
      if (Date.now() >= it.until) finishCheck(this, { token, target: it.target, ok: false });
    if (this.batch?.expires < Date.now()) this.batch = null;
    if (!this.lastArchive || Date.now() - this.lastArchive >= 15 * 60_000) {
      this.lastArchive = Date.now();
      this.later("archive", 500, () => this.queue.scan());
    }
    if (!this.lastQuota || Date.now() - this.lastQuota >= 5 * 60_000) {
      this.lastQuota = Date.now();
      for (const [i, id] of peers.entries())
        if (this.cfg.settings.providerInstances[id]?.quotaAccess)
          this.later("quota:" + id, 1800 * (i + 1), () => this.refreshModels(id, true));
    }
    this.publish();
  }
  later(key, ms, fn) {
    if (this.closed || this.timeouts.has(key)) return;
    const timer = setTimeout(() => {
      this.timeouts.delete(key);
      if (!this.closed)
        Promise.resolve()
          .then(fn)
          .catch(() => {});
    }, ms);
    timer.unref();
    this.timeouts.set(key, timer);
  }
  configGeneration = 0;
  catalogReads = new Map();
  async refreshConfig() {
    const generation = ++this.configGeneration;
    const cfg = await this.rpc.request("server.getConfig");
    if (this.closed || generation !== this.configGeneration) return;
    if (this.store.environment !== cfg.environment.environmentId) {
      this.fail();
      return;
    }
    this.cfg = cfg;
    this.publish();
  }
  async refreshModels(instanceId, limitsOnly = false) {
    if (instanceId) need(peers.includes(instanceId));
    // Coalesce only identical display requests. Explicit execution and consent
    // checks stay in the daemon and never borrow a catalog read.
    const key = (instanceId ?? "*") + (limitsOnly ? ":limits" : ":models");
    const pending = this.catalogReads.get(key);
    if (pending) return pending;
    const request = this.rpc
      .request("server.refreshProviders", {
        ...(instanceId ? { instanceId } : {}),
        fresh: true,
        ...(limitsOnly ? { limitsOnly: true } : {}),
      })
      .then(() => (this.closed ? undefined : this.refreshConfig()));
    this.catalogReads.set(key, request);
    try {
      await request;
    } finally {
      this.catalogReads.delete(key);
    }
  }
  async authenticate(id) {
    need(peers.includes(id));
    this.auth.get(id)?.();
    let opened = false;
    const flow = await this.rpc.request("provider.auth.start", { instanceId: id });
    if (this.closed) return;
    const update = (s) => {
      if (this.closed || (s.flowId && s.flowId !== flow.flowId)) return;
      const url = authLink(s.authorizationUrl);
      if (!opened && url) {
        opened = true;
        this.emit("login", { id, url });
      }
      if (["succeeded", "failed", "cancelled"].includes(s.phase)) {
        this.auth.get(id)?.();
        this.auth.delete(id);
        this.emit("notice", {
          text: s.phase === "succeeded" ? "登录完成，正在更新模型。" : "登录未完成，可重新连接。",
        });
        this.later("login:" + id, 250, () => this.refreshModels(id));
      }
    };
    this.auth.set(
      id,
      this.rpc.subscribe("provider.auth.subscribe", { instanceId: id }, update, () => {}),
    );
    update(flow);
    this.emit("notice", { text: "请在服务商的登录窗口完成验证。" });
  }
  project(p) {
    if (p.archivedAt || !p.workspaceRoot) {
      this.projects.delete(p.id);
      return;
    }
    this.projects.set(p.id, {
      id: p.id,
      name: p.id === this.scratch ? "临时工作区" : p.title,
      workspaceRoot: p.workspaceRoot,
      scratch: p.id === this.scratch,
    });
  }
  checkProject(room) {
    const p = this.projects.get(room.projectId);
    need(
      p &&
        p.workspaceRoot === room.workspace &&
        p.scratch === room.scratch &&
        room.environmentId === this.store.environment,
      "项目位置或连接已变化，请先核对原项目。",
    );
  }
  rooms() {
    return this.store.list("room:");
  }
  assistants() {
    return this.store.get("assistants", []);
  }
  draft(r) {
    return this.store.get("draft:" + (r?.id ?? ""));
  }
  route(r) {
    return this.store.get("route:" + (r?.id ?? ""));
  }
  view(room) {
    const v = viewOf(room, this.projected, {
      active: this.active,
      loaded: this.loaded,
      stale: this.stale,
      verifiedAt: this.verifiedAt,
      hydrating: this.hydrating,
      environment: this.store.environment,
    });
    const goals = goalsFor(this, room);
    return { ...v, goals, openGoals: goals.filter((g) => g.status !== "complete").length };
  }
  select(id, change) {
    need(typeof id === "string", "找不到这段对话。");
    need(!this.unsavedDrafts.has(this.selected), "当前草稿尚未保存，请先重试保存后再切换对话。");
    const result = this.store.transact(() => {
      const value = change?.();
      const room = id && this.store.room(id);
      need(!id || room, "找不到这段对话。");
      if (room) rememberVisit(this, room);
      this.store.set("selected", id);
      return value;
    });
    this.showSelected(id);
    return result;
  }
  showSelected(id) {
    this.selected = id || "";
    this.editing = null;
    this.lastCount = 80;
    this.batch = null;
    this.lastSent = "";
    this.publish();
  }
  async refreshRoom(room, strict = true) {
    const ids = threads(room);
    const reads = await Promise.allSettled(ids.map((id) => this.fetchThread(id, true)));
    if (!strict) return;
    const rows = this.view(this.store.room(room.id) ?? room).rows;
    const problem = reads.find(
      (r, i) => r.status === "rejected" && rows.some((row) => row.thread === ids[i] && row.stale),
    );
    if (problem) throw problem.reason;
    // ArchiveQueue rechecks immediately after a fresh thread read. An
    // unverified ledger defers this room without changing seven-day policy.
    if (this.queue.busy && this.archive.enabled) await checkRunlog(this, [room]);
  }
  async reconcile(id) {
    const room = this.store.room(id);
    need(id && id === this.selected && room && !isReadOnlyRoom(room, this.store.environment));
    if (this.reading.has(id)) return;
    this.reading.add(id);
    for (const thread of threads(room)) this.droppedSubscriptions.delete(thread);
    this.publish();
    try {
      await this.refreshRoom(room, false);
      if (this.closed || this.selected !== id) return;
      const v = this.view(this.store.room(id));
      this.emit("notice", {
        text: v.uncertain
          ? "仍有结果待核实。未重发任何任务。"
          : threads(room).length
            ? "已核对原任务。"
            : "已核对本机记录。",
      });
    } finally {
      this.reading.delete(id);
      this.publish();
    }
  }
  async fetchThread(id, fresh = false) {
    const current = this.readsInProgress.get(id);
    if (current) {
      if (!fresh) return current;
      await current.catch(() => {});
      return this.fetchThread(id);
    }
    const run = this.loadThread(id);
    this.readsInProgress.set(id, run);
    try {
      const pr = await run;
      this.stale.delete(id);
      this.verifiedAt.set(id, Date.now());
      return pr;
    } catch (error) {
      this.stale.add(id);
      throw error;
    } finally {
      this.readsInProgress.delete(id);
    }
  }
  async loadThread(threadId) {
    const checks = controlChecks(this, threadId);
    const projection = await this.rpc.request("orchestration.getThreadProjection", {
      threadId,
      ...(checks.length ? { controlChecks: checks } : {}),
    });
    need(!this.closed && projection.thread?.id === threadId);
    const earlier = this.projected.get(threadId);
    const index = indexProjection(projection);
    const previousIndex = indexProjection(earlier);
    const timestamp = (x) => Date.parse(x?.updatedAt?.toJSON?.() ?? x?.updatedAt ?? "");
    need(!(timestamp(projection) < timestamp(earlier)), "收到较早的回执，已保留最新结果。");
    const changes = [];
    for (const r of this.rooms()) {
      let changed = false;
      for (const p of packets(r)) {
        if (p.threadId !== threadId || p.to === "api") continue;
        if (isReadOnlyRoom(r, this.store.environment)) continue;
        need(sameThread(r, p, projection), "原任务的连接或项目已变化，已保留上次结果。");
        const run = runFor(p, projection, index);
        if (!run) {
          need(
            !p.receipt && !runFor(p, earlier, previousIndex) && !index.runs.has(p.messageId),
            "原任务暂不可查，已保留上次结果。",
          );
          continue;
        }
        const previous = runFor(p, earlier, previousIndex);
        if (finished.has(previous?.status))
          need(
            run.status === previous.status || run.status === "rolled_back",
            "回执倒退，已保留上次结果。",
          );
        const status = finished.has(run.status) ? run.status : "active";
        if (p.control && rememberGoalAccount(this, p)) changed = true;
        if (
          status === "active" &&
          (p.stop || p.retryStop || p.answers) &&
          reconcileControls(this, p, run, checks, projection)
        )
          changed = true;
        if (p.receipt && finished.has(p.receipt.status)) {
          need(
            status === p.receipt.status || status === "rolled_back",
            "回执状态发生冲突，请核实原任务。",
          );
        }
        // Migrated sends lack command IDs. If a real run appears after a
        // dismissal, keep its receipt even across a subsequent offline start.
        if (
          (p.commandId || p.state !== "sent" || p.receipt || p.resolution) &&
          (!p.receipt || p.receipt.status !== status)
        ) {
          if (acknowledgedUnverified(p)) delete p.resolution;
          p.receipt = { id: run.id, status };
          changed = true;
        }
        if (p.state === "unknown" || p.state === "pending") {
          p.state = "sent";
          changed = true;
        }
        if (
          !r.containsAttachment &&
          index.messages.get(run.id)?.some((m) => m.attachments?.length)
        ) {
          r.containsAttachment = true;
          changed = true;
        }
      }
      if (changed) changes.push(r);
    }
    if (changes.length)
      this.store.transact(() => {
        for (const r of changes) this.store.save(r);
      });
    this.projected.set(threadId, projection);
    if (!projection.runs.some((r) => !finished.has(r.status))) this.controlRooms.delete(threadId);
    return projection;
  }
  pendingThreads() {
    return [
      ...new Set(
        this.rooms()
          .filter((r) => !r.archived && !isReadOnlyRoom(r, this.store.environment))
          .flatMap((r) => {
            const v = this.view(r);
            const open = v.goals.filter(
              (g) => g.status !== "complete" && !this.hydrating.has(g.id),
            );
            const rows = v.rows
              .filter(
                (row) =>
                  row.thread &&
                  row.member !== "api" &&
                  !this.hydrating.has(row.thread) &&
                  !row.handled &&
                  (!finished.has(row.state) || row.stale),
              )
              .map((row) => row.thread);
            return [...rows, ...open.map((g) => g.id)];
          }),
      ),
    ];
  }
  recover(ids = this.pendingThreads(), readAlready = false) {
    if (this.closed || !this.online) return;
    for (const id of ids) {
      if (this.checking.has(id)) continue;
      const start = Date.now();
      const cycle = Symbol();
      this.checking.set(id, cycle);
      const steps = [0, 2000, 8000, 30000];
      const next = (index) => {
        if (this.closed || index >= steps.length) {
          this.checking.delete(id);
          return;
        }
        this.later(
          "check-thread:" + id,
          Math.max(0, start + steps[index] - Date.now()),
          async () => {
            if (this.checking.get(id) !== cycle) return;
            if (this.closed || !this.online) {
              this.checking.delete(id);
              return;
            }
            try {
              await this.fetchThread(id);
            } catch {
              /* retain the last known projection */
            }
            if (this.closed || !this.online || this.checking.get(id) !== cycle) return;
            if (this.pendingThreads().includes(id)) {
              if (index < steps.length - 1) this.droppedSubscriptions.delete(id);
              else if (this.droppedSubscriptions.has(id)) this.stale.add(id);
              next(index + 1);
            } else {
              this.droppedSubscriptions.delete(id);
              this.checking.delete(id);
            }
            this.publish();
          },
        );
      };
      next(readAlready ? 1 : 0);
    }
  }
  dirty(id) {
    this.later("thread:" + id, 125, async () => {
      try {
        await this.fetchThread(id, true);
      } catch {
        this.recover([id], true);
      }
      this.publish();
    });
  }
  watch(ids) {
    for (const [id, unsubscribe] of this.watched)
      if (!ids.has(id)) {
        unsubscribe();
        this.watched.delete(id);
      }
    for (const id of ids)
      if (!this.watched.has(id) && !this.droppedSubscriptions.has(id)) {
        const sub = this.rpc.subscribe(
          "orchestration.subscribeThread",
          { threadId: id },
          (event) => {
            if (event.kind !== "snapshot" || !this.projected.has(id)) this.dirty(id);
          },
          () => {
            if (this.closed || this.watched.get(id) !== sub) return;
            this.watched.delete(id);
            this.droppedSubscriptions.add(id);
            this.stale.add(id);
            // A broken stream must not create a publish -> subscribe -> failure loop.
            this.recover([id]);
            this.publish();
          },
        );
        this.watched.set(id, sub);
      }
  }
  publish() {
    if (!this.loaded || this.waitingForHello || this.closed) return;
    if (this.workbenchOnly) {
      const state = {
        ready: true,
        id: "",
        draft: "",
        rows: [],
        rooms: [],
        contacts: [],
        people: [],
        teams: [],
        models: catalog(this.cfg, []).filter((m) => peers.includes(m.member)),
        projects: [],
        quotas: quotas(this.cfg, this.summary),
        grants: this.store.list("grant:"),
      };
      const key = digest(JSON.stringify(state));
      if (key !== this.lastSent) {
        this.emit("state", state);
        this.lastSent = key;
      }
      return;
    }
    const useCache = !this.archivePreview;
    if (!useCache) this._publishCache = null;
    try {
      let cache = null;
      let state;
      let canStoreCache = false;
      let summariesDirty = true;
      let contactsDirty = true;
      const dirtyRoomIds = new Set();
      const dirtyDraftIds = new Set();
      let allRooms = null;
      let roomById = null;
      let views = null;
      if (useCache) {
        const sync = this.store.syncChanges(this._publishCache?.cursor ?? null);
        cache = this._publishCache;
        canStoreCache = sync.cursor !== null;
        const full =
          !cache ||
          sync.full ||
          !canStoreCache ||
          cache.store !== this.store ||
          cache.environment !== this.store.environment ||
          cache.loaded !== this.loaded;
        if (full) {
          cache = {
            ...readPublishSnapshot(this, this.store.listRoomKeys()),
            store: this.store,
            environment: this.store.environment,
            loaded: this.loaded,
            cursor: sync.cursor,
            rooms: new Map(),
            prevActive: new Set(),
            sortedEntries: [],
            summariesHash: "",
            contacts: [],
            contactsHash: "",
            summariesDirty: true,
            contactsDirty: true,
          };
        } else {
          cache.cursor = sync.cursor;
          summariesDirty = cache.summariesDirty;
          contactsDirty = cache.contactsDirty;
          let orderDirty = false;
          let teamsDirty = false;
          let grantsDirty = false;
          let oldDraftsDirty = false;
          const seenKeys = new Set();
          for (const key of sync.keys ?? []) {
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            if (key.startsWith("room:")) {
              dirtyRoomIds.add(key.slice(5));
              orderDirty = true;
              summariesDirty = true;
            } else if (key.startsWith("draft:")) {
              const draftId = key.slice(6);
              if (draftId === "") {
                cache.blankDraft = this.store.get(key);
              } else {
                if (this.store.get(key)) cache.draftFlags.add(draftId);
                else cache.draftFlags.delete(draftId);
                dirtyDraftIds.add(draftId);
              }
            } else if (key.startsWith("contact:")) {
              const contactId = key.slice(8);
              const pref = this.store.get(key);
              if (pref === null) cache.contactPrefs.delete(contactId);
              else cache.contactPrefs.set(contactId, pref);
              contactsDirty = true;
            } else if (key === "assistants") {
              cache.assistants = this.assistants();
              contactsDirty = true;
            } else if (key === "unbound") {
              cache.unbound = this.store.get("unbound", []);
              contactsDirty = true;
            } else if (key === "primaryChoice") {
              cache.primaryChoice = this.store.get("primaryChoice");
            } else if (key === "divano:setting:codex") {
              cache.settingCodex = this.store.get("divano:setting:codex");
            } else if (key === "divano:setting:antigravity") {
              cache.settingAg = this.store.get("divano:setting:antigravity");
            } else if (key.startsWith("team:")) {
              teamsDirty = true;
            } else if (key.startsWith("grant:")) {
              grantsDirty = true;
            } else if (key.startsWith("oldDraft:")) {
              oldDraftsDirty = true;
            } else if (key === "migration") {
              cache.migration = this.store.get("migration");
            }
          }
          if (orderDirty) {
            const prevOrder = cache.roomOrder;
            cache.roomOrder = this.store.listRoomKeys();
            const alive = new Set(cache.roomOrder);
            for (const cachedId of cache.rooms.keys()) {
              if (!alive.has(cachedId)) cache.rooms.delete(cachedId);
            }
            if (
              prevOrder.length !== cache.roomOrder.length ||
              prevOrder.some((prevId, i) => prevId !== cache.roomOrder[i])
            ) {
              contactsDirty = true;
            }
            summariesDirty = true;
          }
          if (teamsDirty) cache.teams = this.store.list("team:");
          if (grantsDirty) cache.grants = this.store.list("grant:");
          if (oldDraftsDirty) cache.oldDrafts = this.store.list("oldDraft:");
        }
        state = cache;
      } else {
        allRooms = this.rooms();
        roomById = new Map(allRooms.map((r) => [r.id, r]));
        views = new Map();
        state = readPublishSnapshot(
          this,
          allRooms.map((r) => r.id),
        );
      }
      let changedActive = null;
      if (useCache) {
        if (this.active.size !== cache.prevActive.size) {
          changedActive = new Set();
        } else if (this.active.size > 0) {
          for (const id of this.active) {
            if (!cache.prevActive.has(id)) {
              changedActive = new Set();
              break;
            }
          }
        }
        if (changedActive) {
          for (const id of this.active) if (!cache.prevActive.has(id)) changedActive.add(id);
          for (const id of cache.prevActive) if (!this.active.has(id)) changedActive.add(id);
          cache.prevActive = new Set(this.active);
        }
      }
      const owners = [];
      const watch = new Set();
      const entries = [];
      const contactMetas = [];
      let current;
      const collectOwners = (list) => {
        for (const o of list) {
          owners.push({ ...o });
          if (o.product !== "api" && this.projected.has(o.thread)) watch.add(o.thread);
        }
      };
      const collectGoals = (room, view) => {
        if (!room.archived && !isReadOnlyRoom(room, this.store.environment)) {
          for (const goal of view.goals) if (goal.status !== "complete") watch.add(goal.id);
        }
      };
      for (const id of state.roomOrder) {
        const hasDraft = state.draftFlags.has(id);
        const selected = id === this.selected;
        let entry = useCache && !selected ? cache.rooms.get(id) : undefined;
        if (entry && isPublishEntryFresh(this, entry, dirtyRoomIds, changedActive)) {
          if (dirtyDraftIds.has(id)) {
            const nextDraft = hasDraft || entry.legacyDraft;
            if (entry.summary.draft !== nextDraft) {
              entry.summary = { ...entry.summary, draft: nextDraft };
              entry.summaryJson = JSON.stringify(entry.summary);
              summariesDirty = true;
            }
          }
          collectOwners(entry.owners);
          entries.push(entry);
          contactMetas.push(entry.contactMeta);
          continue;
        }
        const room = useCache ? this.store.room(id) : roomById.get(id);
        if (!room) {
          if (useCache) {
            cache.rooms.delete(id);
            summariesDirty = true;
            contactsDirty = true;
          }
          continue;
        }
        const view = this.view(room);
        if (!useCache) views.set(id, view);
        if (selected) current = { room, view };
        const summary = makeRoomSummary(this, room, view, hasDraft);
        const summaryJson = JSON.stringify(summary);
        const meta = roomContactMeta(this, room);
        if (useCache) {
          const metaJson = JSON.stringify(meta);
          const prev = cache.rooms.get(id);
          if (!prev || prev.summaryJson !== summaryJson) summariesDirty = true;
          if (!prev || prev.contactMetaJson !== metaJson) contactsDirty = true;
          if (hasDynamicGoal(room, this.projected)) {
            cache.rooms.set(id, { id, summaryJson, contactMetaJson: metaJson, dynamicGoal: true });
          } else {
            cache.rooms.set(
              id,
              buildPublishRoomEntry(this, room, view, summary, summaryJson, meta, metaJson),
            );
          }
        }
        collectGoals(room, view);
        collectOwners(view.owners);
        entries.push({ id, summary, summaryJson });
        contactMetas.push(meta);
      }
      let sortedEntries = useCache ? cache.sortedEntries : [];
      let summariesHash = useCache ? cache.summariesHash : "";
      if (summariesDirty) {
        sortedEntries = entries.sort(
          (a, b) =>
            Number(b.summary.pinned) - Number(a.summary.pinned) || b.summary.time - a.summary.time,
        );
        summariesHash = digest(sortedEntries.map((e) => e.summaryJson).join("\n"));
        if (useCache) {
          cache.sortedEntries = sortedEntries;
          cache.summariesHash = summariesHash;
          cache.summariesDirty = false;
        }
      }
      let contacts = useCache ? cache.contacts : [];
      let contactsHash = useCache ? cache.contactsHash : "";
      if (contactsDirty) {
        contacts = directory(this, contactMetas, {
          meta: true,
          readPrefs: (cid) => state.contactPrefs.get(cid) ?? null,
          assistants: state.assistants,
          unbound: state.unbound,
        });
        contactsHash = digest(JSON.stringify(contacts));
        if (useCache) {
          cache.contacts = contacts;
          cache.contactsHash = contactsHash;
          cache.contactsDirty = false;
        }
      }
      this.watch(watch);
      const all = catalog(this.cfg, this.profiles);
      const room = current?.room;
      const view = current?.view;
      const rows = view?.rows ?? [];
      const limit = this.lastCount ?? 80;
      let start = Math.max(0, rows.length - limit);
      const busyIndex = rows.findIndex(
        (r) =>
          r.localCheck ||
          r.requests?.length ||
          r.canStop ||
          (r.problem && !r.handled) ||
          r.state === "stopping",
      );
      if (busyIndex !== -1) start = Math.min(start, busyIndex);
      const currentPerson = room?.direct ? room.agents[0] : undefined;
      const draft = room ? this.draft(room) : state.blankDraft;
      const primaryKey = "person:" + primaryBotId;
      const lastID = state.contactPrefs.get(primaryKey)?.last;
      const lastRoom = lastID
        ? current?.room?.id === lastID
          ? current.room
          : useCache
            ? this.store.room(lastID)
            : (roomById.get(lastID) ?? null)
        : null;
      const lastPrimary = lastRoom && contactKey(this, lastRoom) === primaryKey ? lastRoom : null;
      const primaryRoute = [
        lastPrimary &&
          (normalizeRoute(this.route(lastPrimary)) ??
            chatChoice(lastPrimary.agents[0], lastPrimary)),
        normalizeRoute(state.primaryChoice),
        preferred(all, "codex", state.settingCodex),
        preferred(all, "antigravity", state.settingAg),
        preferred(all, "codex"),
        preferred(all, "antigravity"),
      ].find(
        (p) =>
          p &&
          all.some(
            (m) =>
              m.member === p.member &&
              m.model === p.model &&
              (!p.effort || m.levels.some((l) => l.id === p.effort)),
          ),
      );
      const savedRoute = normalizeRoute(this.route(room));
      const draftRoute = normalizeRoute(draft?.route);
      const route =
        normalizeRoute(draft?.pendingRoute) ??
        savedRoute ??
        draftRoute ??
        (currentPerson ? chatChoice(currentPerson, room) : (room?.chair ?? primaryRoute));
      const validDraftAssistant =
        draft?.assistant &&
        (draft.assistant === primaryBotId || state.assistants.some((p) => p.id === draft.assistant))
          ? draft.assistant
          : undefined;
      const memberRoutes = memberRouteSnapshots(this, room);
      const pendingOldDrafts = state.oldDrafts.filter((d) => !d.reviewed);
      const summaryById = pendingOldDrafts.length
        ? new Map(sortedEntries.map((e) => [e.id, e.summary]))
        : null;
      const oldDrafts = pendingOldDrafts.map((d) => {
        const linked = summaryById.get(d.room);
        return {
          id: d.id,
          title: linked ? (linked.private ? "私密话题" : linked.title) : "旧版草稿",
          attachment: d.attachment,
        };
      });
      const selectedData = {
        id: this.selected,
        provisional: !!room?.provisional,
        groupMembers: room?.groupMembers ?? [],
        owners,
        draft: draft?.text ?? "",
        draftRevision: draft?.draftRevision ?? "",
        route: route ?? preferred(all, "codex", state.settingCodex) ?? all[0],
        project: resolveDraftProject(this, room, draft),
        title: room ? titleOf(room, 100) : "",
        group: !!room && !room.direct,
        person: currentPerson,
        roster: room?.agents ?? [],
        reading: this.reading.has(this.selected),
        goalActors: goalActors(room, memberRoutes),
        assistant: currentPerson?.id ?? validDraftAssistant ?? primaryBotId,
        archived: !!room?.archived,
        readonly: isReadOnlyRoom(room, this.store.environment),
        book: room?.playbook,
        bookVersion: room?.playbook ? digest(JSON.stringify(room.playbook)) : undefined,
        replyToCard: draft?.replyToCard,
        checked: room?.checked,
        archiveFile: room?.archiveFile,
        earlier: start,
        rows: rows.slice(start),
        memberRoutes,
        contexts: contextBadges(this, room),
        activity: view?.state ?? "idle",
        goals: view?.goals ?? [],
        summary: view?.summary ?? "",
        candidates: useCache ? [] : this.queue.candidates(undefined, allRooms, views),
      };
      const configData = {
        primary: primaryBotId,
        primaryRoute,
        ready: true,
        blankDraft: !!state.blankDraft,
        blankAssistant: state.blankDraft?.assistant ?? primaryBotId,
        unbound: state.unbound,
        models: all,
        presets: presets
          .filter(([, base]) => base)
          .map(([name, base, protocol, thinking]) => ({
            id: name,
            name,
            base,
            protocol,
            thinking,
          })),
        projects: [...this.projects.values()],
        scratch: this.scratch,
        people: state.assistants.map((p) => ({ ...p, ...portrait(p) })),
        teams: state.teams,
        examples,
        quotas: quotas(this.cfg, this.summary),
        grants: state.grants,
        oldDrafts,
        migration: state.migration,
      };
      const hash = digest(
        [
          summariesHash,
          contactsHash,
          JSON.stringify(selectedData),
          JSON.stringify(configData),
        ].join("|"),
      );
      if (this.lastSent !== hash) {
        this.emit("state", {
          ...configData,
          primaryRoute: configData.primaryRoute ? { ...configData.primaryRoute } : undefined,
          unbound: structuredClone(configData.unbound),
          teams: structuredClone(configData.teams),
          grants: structuredClone(configData.grants),
          migration: structuredClone(configData.migration),
          ...selectedData,
          summariesHash,
          contactsHash,
          rooms: sortedEntries.map((e) => ({ ...e.summary })),
          contacts: contacts.map((item) =>
            item.members ? { ...item, members: item.members.map((m) => ({ ...m })) } : { ...item },
          ),
        });
        this.lastSent = hash;
      }
      this._publishCache = useCache && canStoreCache ? cache : null;
    } catch (error) {
      this._publishCache = null;
      throw error;
    }
  }
  historyIndex(a) {
    const query = String(a.query ?? "")
      .trim()
      .slice(0, 128)
      .toLocaleLowerCase();
    const offset = a.offset ?? 0;
    need(Number.isSafeInteger(offset) && offset >= 0);
    const list = [];
    const add = (id, title, archived, kind) => {
      if (!query || title.toLocaleLowerCase().includes(query))
        list.push({ id, title, archived, kind });
    };
    const names = new Map();
    for (const r of this.rooms()) {
      const title = r.private ? "私密话题" : titleOf(r, 100);
      names.set(r.id, title);
      add("room:" + r.id, title, !!r.archived, r.direct ? "私聊" : "团队");
    }
    for (const d of this.store.list("oldDraft:"))
      add("oldDraft:" + d.id, names.get(d.room) ?? "历史草稿", false, "草稿");
    if (this.store.get("draft:")?.text) add("draft:", "未发送的草稿", false, "草稿");
    for (const id of this.store.listDraftFlags())
      add("draft:" + id, names.get(id) ?? "未发送的草稿", false, "草稿");
    this.emit("historyIndex", {
      query,
      offset,
      items: list.slice(offset, offset + 32),
      more: list.length > offset + 32,
    });
  }
  async historyRecord(a) {
    // Never replace a newer record with a late projection from the previous one.
    const reading = Symbol();
    this.currentHistoryRead = reading;
    const id = a.id;
    need(typeof id === "string" && /^(room|draft|oldDraft):[^:]{0,160}$/u.test(id));
    const entry = this.store.get(id);
    need(entry, "找不到这条历史记录。");
    let title = "未发送的草稿",
      text = "";
    if (id.startsWith("room:")) {
      title = entry.private ? "私密话题" : titleOf(entry, 100);
      const projections = new Map();
      if (entry.environmentId === this.store.environment) {
        for (const threadId of new Set(threads(entry))) {
          const pr = await this.rpc
            .request("orchestration.getThreadProjection", { threadId })
            .catch(() => null);
          if (this.closed || this.currentHistoryRead !== reading) return;
          if (pr?.thread?.id === threadId) projections.set(threadId, pr);
        }
      }
      const { rows } = viewOf(entry, projections, {
        loaded: true,
        environment: this.store.environment,
      });
      text = rows
        .map((row) => (row.role === "user" ? "我" : "回复") + "\n" + (row.body || "（暂无正文）"))
        .join("\n\n");
    } else {
      text = entry.text ?? entry.prompt ?? "";
      if (entry.attachment || entry.attachments?.length)
        text += "\n（原草稿含附件，请在原存储位置核对）";
    }
    this.emit("historyRecord", { id, title, text });
  }
  async receive(a) {
    if (this.closed) return;
    try {
      await handle(this, a);
    } catch (error) {
      const issue = {
        nonce: typeof a?.nonce === "string" ? a.nonce : "",
        op: a?.op,
        ...(isUUID(a?.requestId) ? { requestId: a.requestId } : {}),
        text: safeIssue(error),
      };
      if (["memory", "saveMemory", "dropMemory"].includes(a?.op) && typeof a.owner === "string") {
        issue.owner = a.owner;
      }
      if (typeof a?.id === "string") issue.id = a.id;
      else if (a?.op === "draft" && (a?.id === undefined || a?.id === null)) issue.id = "";
      if (a?.op === "draft" && isUUID(a?.draftRevision)) issue.draftRevision = a.draftRevision;
      this.emit("issue", issue);
      this.publish();
    }
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.editing = null;
    this._publishCache = null;
    this._lastDispatchReceipt = null;
    clearInterval(this.tick);
    for (const t of this.timeouts.values()) clearTimeout(t);
    for (const off of [...this.extra, ...this.watched.values(), ...this.auth.values()]) off();
    this.store?.close();
    await this.rpc.close();
  }
}
