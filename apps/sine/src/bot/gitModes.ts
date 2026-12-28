// Parse git diff --raw --no-abbrev --no-renames -z. The rendered patch may
// omit unchanged file modes (including when the target of a symlink changes).
const headerPattern =
  /^:(000000|100644|100755) (000000|100644|100755) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) ([ADM])$/u;

function safePath(path: string) {
  if (/^[A-Za-z]:\/|[\\\p{Cc}]/u.test(path)) return false;
  return path.split("/").every((part) => part && part !== "." && part !== "..");
}

export const BAD_CFG =
  /^(?:include|hook\.|core\.(?:fsmonitor|worktree|attributesfile|hookspath|alternaterefscommand|pager|sshcommand)|filter\.|diff\.external|diff\..*\.(?:command|textconv)|branch\..*\.mergeoptions|merge\..*\.driver|extensions\.worktreeconfig|apply\.)/imu;
export function regularChanges(raw: string, existingOnly = false): readonly string[] | null {
  const fields = raw.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) return null;
  const seen = new Set<string>();
  let oidLength: number | undefined;
  for (let index = 0; index < fields.length; index += 2) {
    const header = fields[index];
    const name = fields[index + 1];
    const match = header && headerPattern.exec(header);
    if (!match || !name || !safePath(name) || seen.has(name)) return null;
    const [, oldMode, newMode, srcOid, dstOid, status] = match;
    if (existingOnly && (status !== "M" || oldMode !== "100644" || newMode !== oldMode))
      return null;
    if (!srcOid || !dstOid) return null;
    oidLength ??= srcOid.length;
    if (srcOid.length !== oidLength || dstOid.length !== oidLength) return null;
    const zero = "0".repeat(oidLength);
    if (
      (status === "A") !== (oldMode === "000000") ||
      (status === "A") !== (srcOid === zero) ||
      (status === "D") !== (newMode === "000000") ||
      (status === "D") !== (dstOid === zero) ||
      (oldMode === newMode && srcOid === dstOid)
    )
      return null;
    seen.add(name);
  }
  return [...seen];
}
