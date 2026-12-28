import { mentionsProtected } from "../bot/protected.ts";
import { experienceDelta } from "../bot/memory.ts";
import { jobFor } from "../bot/domain.ts";
import type { BotEngine } from "../bot/orchestrator.ts";
import { botViews, pendingReviews, recent } from "../bot/projections.ts";
import { exact, invalid, need, recordId, stale, text, unsafe } from "../bot/guards.ts";
import { NodeCrypto } from "../bot/platform.ts";
import type { Access } from "./sessions.ts";

type Ticket = ReturnType<typeof pendingReviews>[number];
// Numeric counters are evidence. A relative path is only necessary in Git
// metadata, and only for visible, non-traversing repository segments.
function publicLine(line: string, patch: boolean) {
  if (!line.includes("/")) return true;
  if (patch) {
    const header = /^(?:--- a\/|\+\+\+ b\/)(\S+)$/u.exec(line);
    const files = /^diff --git a\/(\S+) b\/(\S+)$/u.exec(line);
    const names = header ?? files;
    if (names)
      return names
        .slice(1)
        .every((name) =>
          name.split("/").every((part) => /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(part)),
        );
  }
  return !line.replace(/(?<![a-z0-9_./-])\d{1,3}\/\d{1,3}(?![a-z0-9_./-])/giu, "").includes("/");
}

// Apply desktop privacy rules first. Fail closed on paths, environment references,
// stack frames, concealed controls and protected targets. Never truncate a diff and
// then offer an approval button for the undisplayed bytes.
export function mobileText(value: unknown, max: number, multiline = false, patch = false) {
  const raw = text(value, max, multiline);
  const s = raw.normalize("NFKC");
  const paths =
    /[\p{Cf}\\∕⁄]|%[0-9a-f]{2}|(?:^|[\s/])\.[a-z_]|(?:^|[\s/])(?:credentials?|id_rsa|id_ed25519|secrets?)(?:\.|\/|\s|$)/iu;
  const trace = /\b(?:[a-z]+Error|Traceback|error\s*:|stack\s*:|at\s+\S+\s*\()/iu;
  const secrets =
    /\b(?:process\.env|os\.environ|Bearer|Authorization|decision[_ -]?token|api[_ -]?key|private[_ -]?key|secret|password)\b|\$\{?[a-z_]\w*|\b[a-z_]\w*["']?\s*[=:]\s*\S|[a-z0-9_-]{40,}|\b[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\b/iu;
  need(
    !paths.test(s) &&
      s.split("\n").every((line) => publicLine(line, patch)) &&
      !trace.test(s) &&
      !secrets.test(s) &&
      !mentionsProtected(s, ["memorymd"]) &&
      !/(?:^|[/.])env\b/iu.test(s),
    unsafe,
  );
  return raw;
}
function label(raw: unknown) {
  try {
    return mobileText(raw, 60);
  } catch {
    return "本机助手";
  }
}

const titles = new Map([
  ["provider.send", "发送到模型"],
  ["sandbox.run", "运行隔离检查"],
  ["worktree.merge", "合并工作区改动"],
  ["experience.append", "追加实测经验"],
  ["skill.draft", "保存技能草案"],
]);

function review(t: Ticket, access: Access) {
  need(recordId(t.id) && recordId(t.jobId) && Number.isSafeInteger(t.expires), invalid);
  const risk = t.risk;
  need(risk === "L2" || risk === "L3", invalid);
  const base = { id: t.id, jobId: t.jobId, expiresAt: t.expires, risk, bot: label(t.name) };
  const title = titles.get(t.kind);
  if (!t.active)
    return {
      ...base,
      title: "助手已暂停",
      detail: "请在 Mac 上恢复助手后再处理。",
      model: null,
      revision: null,
    };
  if (!t.localOnly && title && (risk === "L3") === (t.kind === "provider.send")) {
    try {
      // Older code-action tickets lack a project identifier. Require a
      // fresh local review instead of displaying an ambiguous target.
      if (t.kind === "sandbox.run" || t.kind === "worktree.merge")
        need(/^(?:合并到 )?项目 .+ · [A-P]{10} · /u.test(t.prompt), invalid);
      const detail = mobileText(
        t.kind === "experience.append" ? experienceDelta(t.prompt, t.addition) : t.prompt,
        16384,
        true,
        t.kind === "worktree.merge",
      );
      const model =
        risk === "L3"
          ? mobileText(t.model + (t.thinking_level ? " · 思考 " + t.thinking_level : ""), 128)
          : null;
      const conflict = !!t.conflict;
      const view = {
        ...base,
        conflict,
        title: conflict ? "内容已变化，请重新确认 · " + title : title,
        detail,
        model,
      };
      // Bind this exact presentation to one device. The approval credential
      // itself stays in the daemon even if the mobile session is compromised.
      const revision = NodeCrypto.createHmac("sha256", access.digest)
        .update(JSON.stringify([view, t.kind, t.token, t.binding]))
        .digest("base64url");
      return { ...view, revision };
    } catch {
      /* Private or incomplete previews require the native card. */
    }
  }
  return {
    ...base,
    title: "请在 Mac 上处理",
    detail: "此项涉及本机设置或无法安全展示完整内容。",
    model: null,
    revision: null,
  };
}

export function inbox(e: BotEngine, access: Access, check: () => void) {
  return e.s.tx(() => {
    check();
    const now = e.clock();
    const bots = botViews(e.s)
      .filter(
        (b) =>
          b.role !== "worker" &&
          b.status === "active" &&
          ["codex", "antigravity"].includes(b.provider) &&
          recordId(b.id),
      )
      .map((b) => ({ id: b.id, name: label(b.name) }));
    const tickets = pendingReviews(e.s, now)
      .filter((t) => !t.projectOnly)
      .map((t) => review(t, access));
    const jobs = recent(e.s)
      .jobs.filter((j) => !j.projectId)
      .map((j) => {
        need(
          recordId(j.id) &&
            Number.isSafeInteger(j.updatedAt) &&
            /^(queued|running|blocked|needs_approval|needs_verification|completed|failed|cancelled|expired)$/u.test(
              j.status,
            ),
          invalid,
        );
        return { id: j.id, bot: label(j.name), status: j.status, updatedAt: j.updatedAt };
      });
    return { ...e.s.cursor(), bots, tickets, jobs };
  });
}

// Snapshot the entire write request before any asynchronous provider refresh.
// Only these two closed operations can consume a device's authority.
export function mobileWrite(
  e: BotEngine,
  access: Access,
  check: () => void,
  id: string | undefined,
  input: unknown,
) {
  if (id !== undefined) {
    const body = exact(input, "decision", "revision");
    return {
      refresh: body.decision === "approve",
      commit: () => mobileDecision(e, access, check, id, body),
    };
  }
  const body = exact(input, "botId", "prompt", "key");
  return { refresh: true, commit: () => mobileDispatch(e, access, check, body) };
}

function mobileDecision(
  e: BotEngine,
  access: Access,
  check: () => void,
  id: string,
  input: Record<string, unknown>,
) {
  const { decision, revision } = input;
  need(
    recordId(id) &&
      (decision === "approve" || decision === "reject") &&
      typeof revision === "string",
    invalid,
  );
  return e.decide((now) => {
    check();
    const ticket = pendingReviews(e.s, now, id)[0];
    need(ticket && review(ticket, access).revision === revision, stale);
    return { ticketId: id, decision, token: ticket.token };
  });
}

function mobileDispatch(
  e: BotEngine,
  access: Access,
  check: () => void,
  input: Record<string, unknown>,
) {
  const { botId, prompt, key } = input;
  need(recordId(botId) && recordId(key), invalid);
  const jobId = e.dispatch(
    { botId, prompt: mobileText(prompt, 2048, true), key },
    { deviceId: access.device.id, check },
  );
  const status = jobFor(e.s, jobId).status;
  return {
    jobId,
    outcome:
      status === "needs_approval"
        ? "needs_approval"
        : status === "blocked"
          ? "blocked"
          : "received",
  };
}
