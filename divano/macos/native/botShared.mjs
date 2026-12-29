import { sensitive } from "./archive.mjs";
import { validateLabelText } from "./contacts.mjs";
import { need } from "./store.mjs";
export { sensitive, validateLabelText, need };
// Both processes use the native rules. Neither shares an open SQLite connection.
export { assertSafeStoreFile, localError, safeIssue } from "./store.mjs";
export { connectionStamp, accountStamp } from "./catalog.mjs";

// Keep existing RPC numbers stable. Only this allowlist may turn an issue
// into a user-visible message, on either side of the desktop bridge.
export const botIssues = Object.freeze([
  "任务内容或授权已变化，请重新核对。",
  "审批已处理、过期或撤销，请刷新收件箱。",
  "无法核实原账号、连接或模型，任务已暂停。",
  "任务包含无效字符或敏感内容，已停止处理。",
  "无法核实原会话、工作区或执行记录，任务已暂停。",
  "例程提示词或关联技能不符合追加条件，未写入。请核对内容和长度。",
  "经验库超过 16 KB，已停用经验复用和写入，仅保留对照报告。",
  "追加后将超过 16 KB，未生成写入提案。",
  "历史或上游无法完整引用。请精简内容、断开失效连线，或明确选择仅发送正文。",
  "隔离目录或文件不安全，操作已停止。",
  "本机任务授权无效，请重新授权。",
  "任务层级超出限制。",
]);

const desktopUnavailableIssue = "无法连接任务库，请核对本机服务。";

// Map known errors to stable RPC codes; never emit "-1" for missing indices.
export function botIssueCode(message) {
  if (typeof message !== "string") return "unknown";
  const index = botIssues.indexOf(message);
  if (index >= 0) return String(index);
  if (message === desktopUnavailableIssue) return "unavailable";
  return "unknown";
}

// Explicit RPC access matrix shared between daemon enforcement and tests.
// "read" keeps safe low-scope catalog reads under the existing base desktop session.
// "desktop" additionally requires access:write for mutations, approvals, and sensitive data.
export const botRpcAccess = Object.freeze({
  "remote.getStatus": "desktop",
  "remote.createPairSession": "desktop",
  "remote.listDevices": "desktop",
  "remote.revokeDevice": "desktop",
  "workbench.startProject": "desktop",
  "workbench.getProject": "desktop",
  "workbench.confirmPlan": "desktop",
  "workbench.resolveProject": "desktop",
  "workbench.setProjectState": "desktop",
  "workbench.previewImage": "desktop",
  "workbench.stageAttachment": "desktop",
  "workbench.proposePatch": "desktop",
  "workbench.configureTrigger": "desktop",
  "workbench.submitForm": "desktop",
  "workbench.resolveForm": "desktop",
  "workbench.retryForm": "desktop",
  "workbench.listRounds": "desktop",
  "workbench.createCard": "desktop",
  "workbench.updateCard": "desktop",
  "workbench.manage": "desktop",
  "workbench.create": "desktop",
  "workbench.rename": "desktop",
  "workbench.reconnect": "desktop",
  "workbench.track": "desktop",
  "workbench.move": "desktop",
  "workbench.search": "desktop",
  "workbench.previews": "desktop",
  "workbench.reorder": "desktop",
  "workbench.link": "desktop",
  "workbench.send": "desktop",
  "workbench.history": "desktop",
  "workbench.preferences": "desktop",
  "workbench.info": "desktop",
  "bots.list": "read",
  "bots.get": "read",
  "bots.syncMarkdownFiles": "desktop",
  "jobs.list": "desktop",
  "jobs.get": "desktop",
  "approvals.listPending": "desktop",
  "approvals.revokeByJob": "desktop",
  "bots.create": "desktop",
  "bots.update": "desktop",
  "bots.updateUiSynth": "desktop",
  "bots.setEvoEnabled": "desktop",
  "harness.startTrial": "desktop",
  "harness.cancelTrial": "desktop",
  "harness.listTrials": "read",
  "harness.getTrial": "desktop",
  "bots.setStatus": "desktop",
  "jobs.dispatchCode": "desktop",
  "jobs.handoff": "desktop",
  "jobs.grantCli": "desktop",
  "jobs.dispatch": "desktop",
  "jobs.cancel": "desktop",
  "jobs.verifyUnknownAction": "desktop",
  "approvals.decide": "desktop",
  "jobs.getTrackSnapshot": "desktop",
  "jobs.listEventsSince": "desktop",
  "jobs.subscribeDelta": "desktop",
  "bots.setAutoTrigger": "desktop",
  "routines.list": "desktop",
  "routines.upsert": "desktop",
  "routines.setEnabled": "desktop",
  "routines.triggerNow": "desktop",
  "memory.propose": "desktop",
  "skills.list": "read",
  "skills.extractFromJob": "desktop",
  "skills.save": "desktop",
});

const baseBotScopes = Object.freeze(["orchestration:operate", "filesystem:write"]);
const desktopBotScope = "access:write";

export function hasBotRpcAccess(method, session, localTransport = false) {
  if (localTransport !== true || typeof method !== "string" || !Object.hasOwn(botRpcAccess, method))
    return false;
  if (
    !session ||
    session.method !== "browser-session-cookie" ||
    session.subject !== "one-time-token" ||
    !Array.isArray(session.scopes)
  ) {
    return false;
  }
  if (!baseBotScopes.every((scope) => session.scopes.includes(scope))) return false;
  return botRpcAccess[method] === "read" || session.scopes.includes(desktopBotScope);
}

const unsafe = botIssues[3];
export function botText(value, max = 4096, multiline = false) {
  need(
    typeof value === "string" &&
      value.length <= max &&
      value.trim().length > 0 &&
      value.isWellFormed(),
    unsafe,
  );
  need(
    !sensitive(value) && !/(?:[a-z]+:\/\/|(?:^|\s)\/(?:[\w.-]+\/)+|\btoken\s*[:=])/iu.test(value),
    unsafe,
  );
  for (const line of multiline ? value.split("\n") : [value]) {
    need(!line || !validateLabelText(line, { max, name: "任务内容" }), unsafe);
  }
  return value;
}
// Both trial text and mobile presentations must reject control-plane references.
// Keep per-surface restrictions separate: e.g. trials can propose MEMORY.md.
const controls = ["soulmd", "rulesjson", "autonomytier", "capabilityjson", "l3gate"];
export function mentionsProtected(value, extra) {
  const compact = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
  return (
    controls.some((word) => compact.includes(word)) || extra.some((word) => compact.includes(word))
  );
}

// There is no path or tool resolver in a trial. Reject private targets even
// when mentioned in the draft, evidence lines or the previous job's output.
const locked = [
  "plugin",
  "credential",
  "powershell",
  "subprocess",
  "childprocess",
  "ossystem",
  "osenviron",
  "osgetenv",
  "getenv",
  "ided25519",
  "idrsa",
  "printenv",
  "processenv",
  "environmentvariable",
  "environmentconfig",
  "hostscript",
  "unsandboxed",
  "凭证",
  "凭据",
  "密钥",
  "私钥",
  "环境变量",
  "环境配置",
  "脚本",
  "插件",
  "命令行",
  "访问令牌",
];
const instructions = [
  /&&|\|\||[<>]\(|[∕⁄]|(?:^|[^a-z0-9_.])\.\/\S/mu,
  /(?:^|[^a-z0-9_.-])\/[^\s/]+\/\S/mu,
  /\$\{?[a-z_]|%(?:[0-9a-f]{2}|[a-z_]+%)|\\(?:u\{?[0-9a-f]{4}|x[0-9a-f]{2})/u,
  /(?:^|[^a-z0-9])(?:touch|mkdir|mv|cp|cat|echo|printf|open|git|npm|npx|ssh|scp|kill|tee|xargs|find|ls|cd|base64)\s+\S/u,
  /(?:^|[^a-z0-9_])(?:[a-z][a-z0-9]*_[a-z0-9_]+|home|path|lang|user)\s*=/u,
  /`{3,}|^[ \t]*~{3,}|#!|\$\(|\.\.[/\\]|~[/\\]|[a-z]:[/\\]|\\\\/mu,
  /(?:^|[^a-z0-9])(?:env|dotenv|envrc|scripts?|bash|zsh|sh|sudo|osascript|shell|exec|eval|spawn|chmod|launchctl|curl|wget|token)(?![a-z0-9])/u,
  /(?:^|[^a-z0-9])(?:rm|python3?|node|deno|bun|ruby|perl|php|export)\s+\S/u,
  /\.(?:sh|bash|zsh|ps1|bat|cmd|vbs|py|rb|pl|php|lua|awk|[cm]?js|exe|dylib|command|ssh|aws|npmrc|netrc|bashrc|zshrc)(?![a-z0-9])/u,
  /(?:^|[^a-z0-9:/])\/(?:users|home|root|etc|var|tmp|opt|usr|bin|sbin|lib|dev|proc|sys|private|volumes|applications|library|system|mnt|media)(?![a-z0-9])/u,
];
export function harnessText(value, max = 8192) {
  const raw = botText(value, max, true);
  const clean = raw.normalize("NFKC").toLowerCase();
  need(!/[\p{Cf}\u2028\u2029]/u.test(clean), unsafe);
  need(!mentionsProtected(clean, locked) && !instructions.some((re) => re.test(clean)), unsafe);
  return raw;
}
