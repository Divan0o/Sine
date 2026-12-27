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
]);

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
