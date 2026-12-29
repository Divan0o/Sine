import { localError, need } from "./guards.ts";
import { NodeChildProcess, NodeFS, NodePath } from "./platform.ts";

const identifiers = { SineRename: "rename", SineTailnet: "tailnet", SineAgent: "agent" } as const;

export function toolIdentity(tool: string, issue: string): string {
  try {
    need(
      typeof tool === "string" &&
        NodePath.isAbsolute(tool) &&
        !/[\x00-\x1f\x7f]/u.test(tool) &&
        NodeFS.realpathSync.native(tool) === tool,
      issue,
    );
    const st = NodeFS.lstatSync(tool, { bigint: true });
    need(
      st.isFile() &&
        st.nlink === 1n &&
        (st.mode & 0o6022n) === 0n &&
        (st.mode & 0o100n) !== 0n &&
        (st.uid === 0n || Number(st.uid) === process.getuid?.()),
      issue,
    );
    return [st.dev, st.ino, st.size, st.ctimeNs].join("/");
  } catch {
    throw localError(issue);
  }
}

// Resolve only next to this app's runtime. Explicit binaries are used by
// isolated test fixtures, never derived from a message, PATH or environment.
export function nativeHelper(name: keyof typeof identifiers, issue: string, tool?: string) {
  const binary = tool ?? NodePath.join(NodePath.dirname(process.execPath), name);
  let pin: string | undefined;
  function identity() {
    try {
      if (!tool)
        need(
          process.execPath.endsWith(".app/Contents/MacOS/node") &&
            NodeFS.realpathSync.native(process.execPath) === process.execPath,
          issue,
        );
      need(NodePath.basename(binary) === name, issue);
      return toolIdentity(binary, issue);
    } catch {
      throw localError(issue);
    }
  }
  function ready() {
    need(pin !== undefined && identity() === pin, issue);
    return binary;
  }
  async function prepare(signal?: AbortSignal) {
    need(!signal?.aborted, issue);
    if (pin !== undefined) {
      ready();
      return;
    }
    const before = identity();
    const run = (command: string, args: string[]) =>
      new Promise<void>((done, fail) => {
        NodeChildProcess.execFile(
          command,
          args,
          {
            cwd: "/",
            env: {},
            timeout: 10000,
            killSignal: "SIGKILL",
            maxBuffer: 16384,
            ...(signal ? { signal } : {}),
          },
          (error) => (error ? fail(localError(issue)) : done()),
        );
      });
    try {
      if (!tool) {
        const app = NodePath.resolve(NodePath.dirname(binary), "../..");
        await run("/usr/bin/codesign", [
          "--verify",
          "--strict",
          "--deep",
          '-R=identifier "com.divano.desk.mac"',
          app,
        ]);
        await run("/usr/bin/codesign", [
          "--verify",
          "--strict",
          '-R=identifier "com.divano.desk.mac.' + identifiers[name] + '"',
          binary,
        ]);
      }
      need(identity() === before, issue);
      // Let macOS assess the binary outside the SQLite write transaction
      // or the socket's synchronous bind deadline.
      await run(binary, ["probe"]);
      need(
        !signal?.aborted && before === identity() && (pin === undefined || pin === before),
        issue,
      );
      pin = before;
    } catch {
      throw localError(issue);
    }
  }
  return { prepare, ready };
}
