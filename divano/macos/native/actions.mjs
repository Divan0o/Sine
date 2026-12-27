import * as NodePath from "node:path";
import * as NodeFS from "node:fs";
import {
  canChangeProject,
  createTopic,
  projectFields,
  updateContact,
  validateLabelText,
} from "./contacts.mjs";
export { validateLabelText };
import { isReadOnlyRoom, packets, resolveIssue } from "./timeline.mjs";
import { checkRunlog, handleBot, openBots, refreshBots } from "./bots.mjs";
import { rebindGoal } from "./goals.mjs";
import { recordId } from "../../../packages/client-runtime/src/divano/migration.ts";
import { graphemePrefix } from "../../../packages/shared/src/graphemePrefix.ts";
import { need, localError, uuid, digest } from "./store.mjs";
import { begin, confirm, dispatch, recordAPI, actOnRequest } from "./rounds.mjs";
import { bindNotes, memoryBindings } from "./context.mjs";
import { inspectContext, isUUID, normalizeRoute, sameRoute } from "./proposal.mjs";
import { finishCheck, acceptCheck } from "./checks.mjs";
import { peers, titles, apiSlug, catalog, selection, resolvedModel } from "./catalog.mjs";
import {
  primaryBotId,
  lockedProfiles,
  faces,
  waves,
  look,
} from "../../../packages/client-runtime/src/divano/profiles.ts";
import { profileText, labelKey } from "../../../packages/client-runtime/src/divano/profileText.ts";
import { chatChoice } from "../../../packages/client-runtime/src/divano/direct.ts";
import {
  templateCopy,
  validChecks,
  exportPlaybook,
  importPlaybook,
} from "../../../packages/client-runtime/src/divano/playbooks.ts";
import {
  importRoom,
  exportRoom,
  transferLimit,
} from "../../../packages/client-runtime/src/divano/transfer.ts";
import {
  memoryKey,
  readMemory,
  writeMemory,
  memoryRoute,
} from "../../../packages/client-runtime/src/divano/memory.ts";

function describeMemoryRoute(c, route) {
  if (!route) return { bound: false, routeID: "", model: "" };
  let parsed;
  try {
    parsed = JSON.parse(route);
  } catch {
    return { bound: true, routeID: "", model: "原连接已不可用" };
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length < 2 ||
    !parsed.slice(0, 2).every((v) => typeof v === "string")
  )
    return { bound: true, routeID: "", model: "原连接已不可用" };
  const [member, slug] = parsed;
  if (member === "api") {
    const slash = slug.indexOf("/");
    if (slash <= 0) return { bound: true, routeID: "", model: "原连接已不可用" };
    const profileId = slug.slice(0, slash);
    const profile = c.profiles.find((p) => p.id === profileId);
    try {
      if (!profile || memoryRoute("api", slug, profile) !== route)
        return { bound: true, routeID: "", model: "原连接已不可用" };
    } catch {
      return { bound: true, routeID: "", model: "原连接已不可用" };
    }
    return {
      bound: true,
      routeID: "api:" + apiSlug(profile),
      model: (profile.name || "API") + " · " + profile.model,
    };
  }
  if (peers.includes(member)) {
    try {
      if (memoryRoute(member, slug) !== route)
        return { bound: true, routeID: "", model: "原连接已不可用" };
    } catch {
      return { bound: true, routeID: "", model: "原连接已不可用" };
    }
    const available = catalog(c.cfg, c.profiles).find(
      (item) => item.member === member && item.model === slug,
    );
    if (!available)
      return {
        bound: true,
        routeID: "",
        model: titles[member] + " · " + slug + "（暂不可用）",
      };
    return {
      bound: true,
      routeID: available.id,
      model: available.service + " · " + available.name,
    };
  }
  return { bound: true, routeID: "", model: "原连接已不可用" };
}
function memory(c, a) {
  const owner = a.owner;
  need(
    peers.includes(owner) || owner === primaryBotId || c.assistants().some((p) => p.id === owner),
    "请先选择助手。",
  );
  const requestId = optionalRequestId(a, "记忆操作标识无效。");
  const key = memoryKey(c.store.environment, owner);
  let shelf = readMemory(c.store, key);
  if (a.op === "saveMemory" || a.op === "dropMemory") {
    need(a.version === digest(shelf.snapshot ?? ""), "记忆已更新，请重新查看。");
    const found = shelf.notes.find((n) => n.id === a.note);
    const notes = shelf.notes.filter((n) => n.id !== a.note);
    let profile;
    if (a.op === "saveMemory") {
      if (a.note) need(found);
      let route = null;
      if (a.remember) {
        const selected = selection(c.cfg, c.profiles, resolvedModel(a.route));
        profile = selected.profile;
        route = memoryRoute(a.route.member, a.route.model, profile);
      }
      notes.push({ id: a.note || uuid(), time: Date.now(), text: a.text, route });
    } else need(found);
    c.store.transact(() => {
      writeMemory(c.store, shelf, notes);
      const save = a.op === "saveMemory";
      bindNotes(
        c,
        key,
        [save ? notes.at(-1).id : a.note],
        save && a.remember ? a.route : null,
        profile,
      );
      c.store.removeItem("emptyChoice:" + key);
    });
    shelf = readMemory(c.store, key);
  }
  c.emit("memory", {
    owner,
    version: digest(shelf.snapshot ?? ""),
    op: a.op,
    ...(requestId ? { requestId } : {}),
    notes: shelf.notes.map((n) => ({
      id: n.id,
      time: n.time,
      text: n.text,
      ...describeMemoryRoute(c, n.route),
    })),
  });
}
function optionalRequestId(a, message = "操作标识无效。") {
  if (a.requestId === undefined) return undefined;
  need(typeof a.requestId === "string" && isUUID(a.requestId), message);
  return a.requestId;
}
function person(c, a) {
  const requestId = optionalRequestId(a, "助手操作标识无效。");
  const saved = c.assistants();
  const offline = c.store.get("unbound", []);
  const id = a.person.id || uuid();
  const existing = saved.find((x) => x.id === id);
  const unbound = offline.find((x) => x.id === id);
  if (a.person.id) need(existing || unbound);
  const others = saved.filter((p) => p.id !== id);
  const waiting = offline.filter((p) => p.id !== id);
  if (a.op === "savePerson") {
    const p = { ...a.person, id };
    const fields = profileText(p.name, p.duty);
    const key = labelKey(fields.name);
    need(
      !["我", "小弦", ...peers].includes(key) &&
        ![...others, ...waiting].some((item) => labelKey(item.name) === key),
      "助手名称重复或已被占用，请换一个名称。",
    );
    if (p.unbound === true) {
      need(
        !a.person.id &&
          !p.member &&
          !p.model &&
          !p.effort &&
          faces.includes(p.face) &&
          waves.includes(p.wave),
        "请重新核对未连接的助手。",
      );
      waiting.push({ id, ...fields, unbound: true, ...look(p) });
    } else {
      if (unbound)
        need(unbound.wave === p.wave && unbound.face === p.face, "已保存的头像不能修改。");
      if (!p.effort) delete p.effort;
      selection(c.cfg, c.profiles, p);
      others.push(p);
    }
  } else need(existing || unbound);
  c.store.transact(() => {
    c.store.set("assistants", lockedProfiles(saved, others));
    c.store.set("unbound", waiting);
    if (!a.person.id)
      c.store.set("contact:person:" + id, { id: "person:" + id, visited: Date.now() });
    if (a.op === "deletePerson") {
      c.store.removeItem(memoryKey(c.store.environment, id));
      c.store.removeItem(memoryBindings(memoryKey(c.store.environment, id)));
      c.store.removeItem("emptyChoice:" + memoryKey(c.store.environment, id));
      for (const g of c.store.list("grant:"))
        if (g.owner === id) c.store.removeItem("grant:" + g.id);
      for (const draftId of ["", ...c.rooms().map((r) => r.id)]) {
        const d = c.store.get("draft:" + draftId);
        if (d?.assistant === id) {
          const { assistant: _, ...rest } = d;
          c.store.set("draft:" + draftId, rest);
        }
      }
    }
  });
  c.emit("saved", {
    op: a.op,
    id,
    ...(a.person.unbound === true ? { unbound: true } : {}),
    ...(requestId ? { requestId } : {}),
  });
}
function flags(c, a) {
  const r = c.store.room(a.id);
  need(r);
  need(!isReadOnlyRoom(r, c.store.environment), "这段对话仅供查阅。");
  if (a.op === "restore") {
    need(r.archived);
    r.archived = false;
    r.restored = Date.now();
  } else if (a.op === "rename") {
    const requestId = optionalRequestId(a, "重命名操作标识无效。");
    need(!r.archived, "已归档的对话不能重命名。");
    const reason = validateLabelText(a.title, { max: 100, allowEmpty: false, name: "对话名称" });
    need(!reason, reason);
    r.title = a.title.trim();
    c.store.save(r);
    if (requestId) c.emit("saved", { op: "rename", id: r.id, requestId });
    return;
  } else if (a.op === "steps") {
    need(
      r.id === c.selected && !r.archived && !isReadOnlyRoom(r, c.store.environment) && r.playbook,
      "请先切换到可编辑的对话。",
    );
    const checked = r.checked ?? [];
    need(
      typeof a.on === "boolean" &&
        validChecks(r.playbook, [a.index]) &&
        validChecks(r.playbook, checked) &&
        a.bookVersion === digest(JSON.stringify(r.playbook)),
      "流程已变化，请重新核对。",
    );
    // Merge the requested state for this one row into the latest stored set.
    // Ordered IPC makes repeated requests idempotent, even before a redraw.
    if (checked.includes(a.index) === a.on) return;
    r.checked = a.on
      ? [...checked, a.index].sort((x, y) => x - y)
      : checked.filter((i) => i !== a.index);
  } else {
    need(["pinned", "private", "excluded", "archived"].includes(a.key));
    if (a.key !== "archived") {
      need(!r.archived, "已归档的对话不能修改标记，请先恢复对话。");
    } else {
      need(!isReadOnlyRoom(r, c.store.environment), "这段对话仅供查阅。");
      const v = c.view(r);
      need(
        a.value && !v.activeCount && !v.pending && !v.unresolved && !v.uncertain && !v.openGoals,
        "请先处理等待中的操作。",
      );
      need(
        c.editing !== r.id &&
          !c.unsavedDrafts?.has(r.id) &&
          !(c.preparing && !c.preparing.abandoned && c.preparing.id === r.id) &&
          !(c.batch && (c.batch.origin === r.id || c.batch.room?.id === r.id)),
        "当前对话正在编辑或待确认发送，请先完成或取消后再归档。",
      );
    }
    r[a.key] = a.value === true;
  }
  if (a.op === "restore") c.select(r.id, () => c.store.save(r));
  else if (r.archived && r.id === c.selected) c.select("", () => c.store.save(r));
  else c.store.save(r);
}
function normalizeArchiveSettings(value) {
  need(value && typeof value === "object" && typeof value.enabled === "boolean", "归档设置无效。");
  if (!value.enabled) return { enabled: false };
  need(isUUID(value.generation), "归档版本标识无效。");
  need(typeof value.root === "string" && value.root.length > 0, "归档目录无效。");
  need(value.summary === undefined || typeof value.summary === "boolean", "归档格式设置无效。");
  return {
    enabled: true,
    root: value.root,
    summary: value.summary === true,
    generation: value.generation,
  };
}
function excludeRooms(c, exclude) {
  if (exclude === undefined) return;
  need(Array.isArray(exclude), "排除列表无效。");
  const ids = new Set();
  for (const id of exclude) {
    need(typeof id === "string" && isUUID(id), "排除的对话标识无效。");
    ids.add(id);
  }
  if (!ids.size) return;
  c.store.transact(() => {
    for (const id of ids) {
      const room = c.store.room(id);
      need(room, "找不到要排除的对话。");
      if (!room.excluded) c.store.save({ ...room, excluded: true });
    }
  });
}
async function registerFolder(c, a) {
  const requestId = optionalRequestId(a, "项目文件夹操作标识无效。");
  need(
    typeof a.path === "string" &&
      NodePath.isAbsolute(a.path) &&
      NodeFS.statSync(a.path).isDirectory(),
  );
  const workspaceRoot = NodeFS.realpathSync(a.path);
  let project = [...c.projects.values()].find((p) => p.workspaceRoot === workspaceRoot);
  if (!project) {
    const title = NodePath.basename(workspaceRoot);
    const projectId = uuid();
    const r = await c.rpc.request("projects.mutate", {
      type: "project.create",
      title,
      projectId,
      commandId: uuid(),
      workspaceRoot,
    });
    if (r.id === projectId) c.project(r);
    project = c.projects.get(projectId);
  }
  need(project, "请核对所选的项目文件夹。");
  c.publish();
  c.emit("folder", { id: project.id, ...(requestId ? { requestId } : {}) });
}
function prepareRoomExport(c, room) {
  const view = c.view(room);
  const rowsById = new Map(
    view.rows.filter((row) => row.role === "assistant").map((row) => [row.id, row]),
  );
  const omittedEntries = new Set();
  for (const entry of room.entries) {
    let omit = false;
    for (const p of entry.packets) {
      need(p.state !== "pending", "还有消息未确认送达，请先在原对话核实，避免重复派单。");
      const row = rowsById.get(p.messageId);
      const uncertain = p.state === "unknown" || row?.state === "unverified";
      if (uncertain) {
        need(row?.handled === true, "还有结果未知的消息未处理，请先核实并标记已处理后再导出。");
        omit = true;
      }
    }
    if (omit) omittedEntries.add(entry);
  }
  if (omittedEntries.size === 0) return { room, omitted: 0 };
  const roster = new Map((room.agents ?? []).map((agent) => [agent.id, agent.member]));
  const omittedIds = new Set();
  const markOmitted = (entry) => {
    omittedEntries.add(entry);
    if (entry.id !== undefined) omittedIds.add(entry.id);
    for (const p of entry.packets) {
      if (p.messageId !== undefined) omittedIds.add(p.messageId);
    }
  };
  for (const entry of omittedEntries) markOmitted(entry);
  let changed = true;
  while (changed) {
    changed = false;
    const keptSpeakers = new Set();
    for (const entry of room.entries) {
      if (omittedEntries.has(entry)) continue;
      const orphan = entry.packets.some(
        (p) =>
          (p.retryOf !== undefined && omittedIds.has(p.retryOf)) ||
          (Array.isArray(p.references) && p.references.some((r) => omittedIds.has(r?.anchor))) ||
          (p.fromAgentId !== undefined &&
            roster.get(p.fromAgentId) !== p.from &&
            !keptSpeakers.has(JSON.stringify([p.fromAgentId, p.from]))),
      );
      if (orphan) {
        markOmitted(entry);
        changed = true;
        continue;
      }
      for (const p of entry.packets) {
        if (p.agentId) keptSpeakers.add(JSON.stringify([p.agentId, p.to]));
      }
    }
  }
  const kept = room.entries.filter((entry) => !omittedEntries.has(entry));
  need(kept.length > 0, "所有轮次均包含已处理但结果未知的任务，没有可导出的已确认记录。");
  const omitted = omittedEntries.size;
  const firstRemoved = omittedEntries.has(room.entries[0]);
  const omittedGoals = new Set();
  for (const entry of room.entries) {
    if (!omittedEntries.has(entry)) continue;
    const trimmed = entry.text.trim();
    if (!trimmed) continue;
    omittedGoals.add(graphemePrefix(trimmed, 4000));
    omittedGoals.add(trimmed.slice(0, 4000));
  }
  const goal =
    firstRemoved || omittedGoals.has(room.goal.trim())
      ? graphemePrefix(kept[0].text.trim(), 4000) || "已导出的对话"
      : room.goal;
  return { room: { ...room, goal, entries: kept }, omitted };
}
async function quota(c, a) {
  const id = a.member;
  need(peers.includes(id));
  const instance = c.cfg.settings.providerInstances[id];
  need(instance && instance.driver === id);
  await c.rpc.request("server.updateSettings", {
    patch: {},
    providerInstanceMutation: {
      operation: "upsert",
      instanceId: id,
      instance: { ...instance, quotaAccess: a.enabled === true },
    },
  });
  await c.refreshConfig();
  if (a.enabled) await c.refreshModels(id, true);
}
async function refreshDesktop(c, includeRoom = false) {
  // The inbox publishes its own controlled disconnect notice on failure.
  const bots = refreshBots(c)?.catch(() => {});
  try {
    const room = includeRoom && c.store.room(c.selected);
    if (room) await c.refreshRoom(room);
    await c.refreshConfig();
  } finally {
    await bots;
  }
}

export async function handle(c, a) {
  need(c.loaded && !c.closed);
  if (c.workbenchOnly) {
    // Explicit surface for signed desktop clients. No legacy contact, team,
    // dispatch, context mutation or automatic archive/recovery commands.
    switch (a.op) {
      case "hello":
        c.waitingForHello = false;
        c.lastSent = "";
        openBots(c);
        c.publish();
        return;
      case "history.list":
        return c.historyIndex(a);
      case "history.open":
        return c.historyRecord(a);
      case "network":
        c.online = a.online === true;
        return;
      case "wake":
      case "refresh": {
        c.lastSent = "";
        await refreshDesktop(c);
        return;
      }
      case "snapshot":
        c.lastSent = "";
        c.publish();
        return;
      default:
        need(
          ["bot", "models", "login", "quota", "refreshQuota", "revoke"].includes(a.op),
          "旧会话仅供查阅，请从工作台新建任务。",
        );
    }
  }
  switch (a.op) {
    case "bot":
      return handleBot(c, a);
    case "hello":
      c.profiles = a.profiles ?? [];
      c.archivePreview = false;
      c.queue.reset(normalizeArchiveSettings(a.archive ?? { enabled: false }));
      c.lastSent = "";
      c.editing = null;
      c.waitingForHello = false;
      openBots(c);
      c.later("check", 500, () => c.queue.scan(true));
      break;
    case "profiles":
      c.profiles = a.profiles;
      c.batch = null;
      break;
    case "newTopic":
      return createTopic(c, a);
    case "contact": {
      const requestId = optionalRequestId(a);
      if (a.key === "section") {
        const reason = validateLabelText(a.value, { max: 24, allowEmpty: true, name: "分区名" });
        need(!reason, reason);
      }
      updateContact(c, a);
      if (requestId) c.emit("saved", { op: a.op, id: a.contact, requestId });
      break;
    }
    case "select":
      c.select(a.id);
      return;
    case "earlier":
      c.lastCount = (c.lastCount ?? 80) + 80;
      break;
    case "oldDraft": {
      const d = c.store.get("oldDraft:" + a.id);
      need(d && !d.reviewed);
      if (a.reviewed !== true) {
        c.emit("oldDraft", { id: d.id, text: d.prompt });
        return;
      }
      c.store.transact(() => {
        c.store.set("oldDraft:" + d.id, { ...d, reviewed: true });
        const r = d.room ? c.store.room(d.room) : null;
        if (r && !c.store.list("oldDraft:").some((x) => x.room === d.room && !x.reviewed))
          c.store.save({ ...r, legacyDraft: false });
      });
      break;
    }
    case "editing": {
      need(typeof a.id === "string" && typeof a.active === "boolean", "编辑状态无效。");
      if (a.id !== c.selected) return;
      need(!a.id || c.store.room(a.id));
      c.editing = a.active && a.id ? a.id : null;
      return;
    }
    case "draft": {
      const id = a.id === undefined || a.id === null ? "" : a.id;
      need(
        typeof id === "string" &&
          typeof a.text === "string" &&
          a.text.length <= 100000 &&
          (!id || c.store.room(id)),
      );
      const hasRevision =
        a.draftRevision !== undefined && a.draftRevision !== null && a.draftRevision !== "";
      need(!hasRevision || isUUID(a.draftRevision), "草稿版本无效，请重新编辑。");
      const hasFlushToken =
        a.flushToken !== undefined && a.flushToken !== null && a.flushToken !== "";
      need(!hasFlushToken || isUUID(a.flushToken), "草稿确认标识无效，请重试。");
      if (id !== c.selected) return;
      const draftRevision = hasRevision ? a.draftRevision : undefined;
      const flushToken = hasFlushToken ? a.flushToken : undefined;
      const room = id ? c.store.room(id) : undefined;
      if (room) {
        need(
          !room.archived && !isReadOnlyRoom(room, c.store.environment),
          "这段对话仅供查阅，不能保存草稿。",
        );
      }
      const editableProject = canChangeProject(c, room);
      need(a.project == null || typeof a.project === "string", "请选择已连接的工作目录。");
      const validProject = c.projects.has(a.project) ? a.project : undefined;
      const changingProject = room?.provisional && a.project && a.project !== room.projectId;
      // Reject invalid input before taking the write barrier. A previous
      // failed transaction must still block switching until a real save.
      if (changingProject) {
        need(
          validProject && editableProject && !c.batch && !c.preparing,
          "项目已变化，请重新选择。",
        );
      }
      if (a.replyToCard !== undefined) {
        const replying =
          isUUID(a.replyToCard) && room
            ? packets(room).find((packet) => packet.messageId === a.replyToCard)
            : undefined;
        need(replying?.replyCard === 1 && !replying.historical, "卡片来源已变化，请重新核对。");
      }
      c.unsavedDrafts.add(id);
      const validAssistant =
        typeof a.assistant === "string" &&
        a.assistant &&
        (a.assistant === primaryBotId || c.assistants().some((p) => p.id === a.assistant))
          ? a.assistant
          : undefined;
      const draftKey = "draft:" + id;
      const routeKey = "route:" + id;
      const existingRoute = normalizeRoute(c.store.get(routeKey) ?? c.store.get(draftKey)?.route);
      const roomRoute = room?.direct
        ? room.agents?.[0]
          ? chatChoice(room.agents[0], room)
          : undefined
        : room?.chair;
      let nextRoute;
      let clearRoute = false;
      let pendingRoute;
      let routeRejected = false;
      if (a.route === null) {
        clearRoute = true;
      } else if (a.route !== undefined) {
        const normalized = normalizeRoute(a.route);
        if (normalized) {
          let available = false;
          try {
            selection(c.cfg, c.profiles, resolvedModel(normalized));
            available = true;
          } catch {
            available = false;
          }
          if (
            available ||
            sameRoute(normalized, existingRoute) ||
            sameRoute(normalized, roomRoute)
          ) {
            nextRoute = normalized;
          } else if (a.text.trim()) {
            // Keep the unavailable destination tied to this text, not to future messages.
            // The delivery path still validates the model and effort against the live catalog.
            pendingRoute = normalized;
          } else {
            routeRejected = true;
          }
        } else {
          routeRejected = true;
        }
      }
      c.store.transact(() => {
        if (changingProject) {
          c.store.save({ ...room, ...projectFields(c.projects.get(validProject)) });
        }
        const prev = c.store.get(draftKey);
        const choice = "projectChoice:" + id;
        // When no text is left there is no draft row. Keep an unresolved
        // choice, or a blank conversation's selected folder, separately.
        const project = editableProject
          ? a.project == null
            ? (prev?.project ?? c.store.get(choice))
            : (validProject ?? "")
          : undefined;
        if (editableProject) {
          if (!a.text.trim() && (project === "" || (!room && project != null)))
            c.store.set(choice, project);
          else c.store.removeItem(choice);
        }
        if (clearRoute) c.store.removeItem(routeKey);
        else if (nextRoute) c.store.set(routeKey, nextRoute);
        else if (a.route === undefined && !c.store.get(routeKey)) {
          const oldRoute = normalizeRoute(prev?.route);
          if (oldRoute) c.store.set(routeKey, oldRoute);
        }
        if (a.text.trim()) {
          const sameIncarnation =
            prev &&
            prev.text === a.text &&
            prev.replyToCard === a.replyToCard &&
            (prev.project ?? null) === (project ?? null) &&
            (prev.assistant ?? undefined) === (validAssistant ?? undefined) &&
            ((!prev.pendingRoute && !pendingRoute) || sameRoute(prev.pendingRoute, pendingRoute)) &&
            (prev.draftRevision ?? undefined) === (draftRevision ?? undefined) &&
            typeof prev.draftVersion === "string";
          c.store.set(draftKey, {
            text: a.text,
            ...(a.replyToCard ? { replyToCard: a.replyToCard } : {}),
            ...(project != null ? { project } : {}),
            ...(validAssistant ? { assistant: validAssistant } : {}),
            ...(pendingRoute ? { pendingRoute } : {}),
            ...(draftRevision ? { draftRevision } : {}),
            draftVersion: sameIncarnation ? prev.draftVersion : uuid(),
          });
        } else {
          c.store.removeItem(draftKey);
        }
      });
      c.unsavedDrafts.delete(id);
      if (flushToken) {
        c.emit("draftFlushed", {
          flushToken,
          id,
          ...(draftRevision ? { draftRevision } : {}),
          ...(routeRejected ? { routeSaved: false } : {}),
        });
      }
      c.later("draft", 700, () => c.publish());
      return;
    }
    case "locateContext": {
      const room = c.store.room(a.id);
      need(room && c.selected === a.id);
      const rows = c.view(room).rows;
      const index = rows.findIndex((row) => row.id === a.anchor);
      need(index >= 0, "这条原消息已不存在。");
      c.lastCount = Math.max(c.lastCount ?? 80, rows.length - index);
      c.publish();
      c.emit("contextLocated", { id: a.id, anchor: a.anchor, nonce: a.nonce });
      return;
    }
    case "applyContext":
    case "context":
      return inspectContext(c, a);
    case "begin":
      return begin(c, a);
    case "confirm":
      return confirm(c, a);
    case "dispatch":
      return dispatch(c, a);
    case "abandon":
      if (a.nonce === c.batch?.nonce) c.batch = null;
      if (a.nonce && c.preparing?.nonce === a.nonce) {
        c.preparing.abandoned = true;
        c.preparing = false;
      }
      return;
    case "apiResult":
      return recordAPI(c, a);
    case "resolve":
      resolveIssue(c, a);
      break;
    case "rebindGoal":
      return rebindGoal(c, a);
    case "response":
    case "stop":
      return actOnRequest(c, a);
    case "checkDecision":
      return acceptCheck(c, a);
    case "checkResult":
      return finishCheck(c, a);
    case "revoke":
      c.store.removeItem("grant:" + a.grant);
      break;
    case "memory":
    case "saveMemory":
    case "dropMemory":
      return memory(c, a);
    case "savePerson":
    case "deletePerson":
      person(c, a);
      break;
    case "flag":
    case "rename":
    case "steps":
    case "restore":
      flags(c, a);
      break;
    case "folder":
      return registerFolder(c, a);
    case "team": {
      const requestId = optionalRequestId(a, "团队操作标识无效。");
      const creationId = a.creationId;
      if (creationId !== undefined) {
        need(!a.id && recordId(creationId), "团队创建标识无效。");
      }
      const book = templateCopy(a.book);
      need(labelKey(book.name), "团队名称不能包含不可见或控制字符。");
      const id = a.id || creationId || uuid();
      const key = "team:" + id;
      if (creationId) {
        // The initial digest survives later edits and deletion. A stale retry
        // must neither roll a team back nor recreate a removed team.
        const receipt = "teamCreate:" + creationId;
        const fingerprint = digest(JSON.stringify(book));
        c.store.transact(() => {
          const original = c.store.get(receipt);
          if (original) {
            need(original === fingerprint, "这次创建已有其他内容，请核对团队或另建。");
            need(c.store.get(key), "原团队已移除。如需保留，请另建团队。");
            return;
          }
          need(!c.store.get(key), "团队标识已使用，请重新核对。");
          c.store.set(key, { id, book });
          c.store.set(receipt, fingerprint);
        });
      } else {
        if (a.id) need(c.store.get(key));
        c.store.set(key, { id, book });
      }
      c.emit("saved", {
        op: "team",
        id,
        ...(creationId ? { creationId } : {}),
        ...(requestId ? { requestId } : {}),
      });
      break;
    }
    case "deleteTeam":
      c.store.removeItem("team:" + a.id);
      break;
    case "export": {
      const team = a.kind === "team";
      if (team) {
        const text = exportPlaybook(c.store.get("team:" + a.id).book);
        c.emit("export", { kind: a.kind, text });
        return;
      }
      const room = c.store.room(a.id);
      need(room?.entries.length, "本机检查没有可导出的任务引用。");
      const { room: exportTarget, omitted } = prepareRoomExport(c, room);
      let text = exportRoom(exportTarget, true);
      if (omitted > 0) {
        const payload = JSON.parse(text);
        payload.omittedUnknownRounds = omitted;
        text = JSON.stringify(payload);
        need(
          new TextEncoder().encode(text).length <= transferLimit,
          "这个群聊超过 4 MB，请留在原窗口查看。",
        );
      }
      c.emit("export", {
        kind: a.kind,
        text,
        ...(omitted > 0 ? { omitted } : {}),
      });
      return;
    }
    case "import": {
      if (a.kind === "team") {
        const id = uuid();
        c.store.set("team:" + id, { id, book: importPlaybook(a.text) });
      } else {
        const { room } = importRoom(a.text, c.store.environment, c.rooms(), true);
        const r = c.select(room.id, () => c.store.save({ ...room, imported: true }));
        await c.refreshRoom(r).catch(() => {});
      }
      c.emit("notice", { text: "已导入本机。" });
      break;
    }
    case "quota":
      return quota(c, a);
    case "refreshQuota":
      return c.refreshModels(a.member, true);
    case "login":
      return c.authenticate(a.member);
    case "models":
      return c.refreshModels();
    case "snapshot":
      // A bad pipe frame must never trigger a dispatch or a provider/network retry.
      c.lastSent = "";
      if (typeof a.nonce === "string" && isUUID(a.nonce) && typeof a.origin === "string") {
        const receipt = c._lastDispatchReceipt;
        const batchMatches = c.batch?.nonce === a.nonce;
        const expiredIdleBatch =
          batchMatches && !c.batch.delivery && !c.batch.confirming && c.batch.expires <= Date.now();
        if (receipt && receipt.nonce === a.nonce) {
          if (receipt.origin === a.origin) {
            c.emit("sent", {
              id: receipt.id,
              origin: receipt.origin,
              nonce: receipt.nonce,
              ...(receipt.draftCleared ? {} : { text: "" }),
            });
          }
        } else if (expiredIdleBatch) {
          if (c.batch.origin === a.origin && c.preparing?.nonce !== a.nonce) {
            c.batch = null;
            c.emit("issue", {
              op: "dispatch",
              nonce: a.nonce,
              text: "本次待确认的派单已过期或未提交，请核对对话，未自动重发。",
            });
          }
        } else if (!batchMatches && c.preparing?.nonce !== a.nonce) {
          c.emit("issue", {
            op: "dispatch",
            nonce: a.nonce,
            text: "未找到本次待确认的派单记录，可能未提交或已结束，请核对对话，未自动重发。",
          });
        }
      }
      break;
    case "refresh": {
      await refreshDesktop(c, true);
      c.lastSent = "";
      break;
    }
    case "archivePreview": {
      need(typeof a.active === "boolean" && typeof a.paused === "boolean", "归档预览状态无效。");
      if (a.active) await checkRunlog(c, c.rooms());
      c.archivePreview = a.active;
      c.queue.preview(a.paused);
      break;
    }
    case "archivePrepare": {
      need(isUUID(a.nonce), "归档操作标识无效。");
      c.queue.reset(c.archive, "preparing");
      excludeRooms(c, a.exclude);
      c.emit("archivePrepared", { nonce: a.nonce });
      break;
    }
    case "archive": {
      const next = normalizeArchiveSettings(a.archive);
      excludeRooms(c, a.exclude);
      c.queue.reset(next);
      c.publish();
      return c.queue.scan(true);
    }
    case "archiveAck":
      return c.queue.receipt(a);
    case "scan":
      return c.queue.scan(true);
    case "reconcile":
      return c.reconcile(a.id);
    case "network":
      c.online = a.online === true;
      if (c.online) c.recover();
      else {
        for (const id of c.checking.keys()) {
          const key = "check-thread:" + id;
          clearTimeout(c.timeouts.get(key));
          c.timeouts.delete(key);
        }
        c.checking.clear();
      }
      return;
    case "wake": {
      c.recover();
      c.maintain();
      c.later("resume", 200, () => c.queue.scan(true));
      await refreshDesktop(c);
      return;
    }
    default:
      throw localError("无法识别这项操作。");
  }
  c.publish();
}
