import { NodeCrypto, NodeChildProcess, NodeFS, NodePath, NodeOS } from "./platform.ts";
import { documentPattern } from "./protected.ts";
import { probeText, type ProbePlan } from "./contrast.ts";
import { invalid, need } from "./guards.ts";

export type Check = "test" | "build" | "lint";
const commands = {
  test: ["test.mjs"],
  build: ["build.mjs"],
  lint: ["--check", "index.js"],
} as const;
export const protectedCheckEntries: readonly string[] = Object.freeze(
  Object.values(commands).map(args => args.at(-1)!)
);
export function isProtectedCheckPath(path: string): boolean {
  return path.normalize("NFKC").toLowerCase().split(/[\\/]/u)
    .some(segment => protectedCheckEntries.includes(segment.replace(/\.+$/u,"")));
}
const launcher = "/usr/bin/sandbox-exec";
const runtime = process.execPath;
const denied = "隔离检查未通过，请核对后重试。";

// No profile interpolation of user paths. Only the pinned Node binary can
// exec. The loader's system library rules do not grant general file access.
function profile(dir: string, args: string[], readOnly: boolean, frozen: boolean) {
  const parents: string[] = [];
  let parent = NodePath.dirname(dir);
  while (parent !== "/") {
    const name = "P" + parents.length;
    args.push("-D" + name + "=" + parent);
    parents.push('(literal (param "' + name + '"))');
    parent = NodePath.dirname(parent);
  }
  return [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    readOnly ? "(deny process-fork)" : "(allow process-fork)",
    '(allow process-exec (literal (param "NODE")))',
    '(allow file-read* (subpath "/System/Library") (subpath "/usr/lib") (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") (literal (param "NODE")))',
    '(allow file-map-executable (literal (param "NODE")) (subpath "/System/Library") (subpath "/usr/lib"))',
    readOnly
      ? '(allow file-read-metadata (literal (param "ROOT")))'
      : frozen
        ? '(allow file-read* (subpath (param "ROOT")))(allow file-read* file-write* (subpath (param "OUTPUT")))'
        : '(allow file-read* file-write* (subpath (param "ROOT")))',
    `(deny file-read* file-write* (subpath (param "GIT")) (regex #"/(?i:\\.git|${documentPattern})(/|$)"))`,
    "(deny network*)",
    '(allow file-read-metadata (literal "/") (literal "/dev") (literal "/usr") (literal "/System") ' +
      parents.join(" ") +
      ")",
    "(allow sysctl-read)",
  ].join("\n");
}
function invocation(root: string, argv: readonly string[], readOnly: boolean, output?: string) {
  need(
    NodeOS.platform() === "darwin" &&
      NodeFS.realpathSync.native(root) === root &&
      NodeFS.realpathSync.native(runtime) === runtime &&
      NodeFS.statSync(launcher).uid === 0,
    denied,
  );
  const st = NodeFS.lstatSync(root);
  need(st.isDirectory() && (st.mode & 0o777) === 0o700 && st.uid === process.getuid?.(), denied);
  const flags = ["-DROOT=" + root, "-DNODE=" + runtime, "-DGIT=" + NodePath.join(root, ".git")];
  if(output) flags.push("-DOUTPUT=" + output);
  const policy = profile(root, flags, readOnly,!!output);
  return [...flags, "-p", policy, runtime, ...argv];
}
const env = { PATH: "/nonexistent" };
// Executed as fixed code, never loaded from the worktree. Both generations
// must see kernel denial, not a missing file, a refused port or a missing tool.
const probe = String.raw`
const fs=require("node:fs"),cp=require("node:child_process");
function denied(op){try{op()}catch(e){if(e.code==="EPERM"||e.code==="EACCES")return}process.exit(41)}
if(Object.keys(process.env).some(k=>k!=="PATH"&&k!=="__CF_USER_TEXT_ENCODING")||process.env.PATH!=="/nonexistent")process.exit(42);
denied(()=>fs.readFileSync("/etc/passwd"));
denied(()=>fs.openSync(process.execPath,"r+"));
if(cp.spawnSync("/usr/bin/true").error?.code!=="EPERM")process.exit(43);
if(!process.argv[1]){
  const r=cp.spawnSync(process.execPath,["-e",process._eval,"child"],{timeout:3000});
  if(r.status!==0||String(r.stdout)!=="ok")process.exit(44);
}
const c=require("node:net").connect(9,"127.0.0.1");
c.on("connect",()=>process.exit(45));
c.on("error",e=>{if(e.code!=="EPERM"&&e.code!=="EACCES")process.exit(46);process.stdout.write("ok")});
`;
export type CheckReport = { exitCode: number | null; outputDigest: string };
export function checkEntry(root: string, check: Check) {
  need(Object.hasOwn(commands, check), invalid);
  const st = NodeFS.lstatSync(NodePath.join(root, commands[check].at(-1)!), {throwIfNoEntry:false});
  need(st?.isFile() && st.nlink === 1, denied);
}
export class Seatbelt {
  private running = new Map<string, () => void>();
  async available(root: string, id: string) {
    try {
      return (await this.launch(root, id, ["-e", probe], "test")) === "ok";
    } catch {
      return false;
    }
  }
  async run(root: string, id: string, check: Check, frozen = false, report?: (result: CheckReport) => void) {
    checkEntry(root, check);
    const args = commands[check];
    if (!frozen) return (await this.launch(root, id, args, "check")) !== undefined;
    // Worker reviews test a fixed tree. Only disposable output is writable.
    const output = NodeFS.mkdtempSync(NodePath.join(NodeFS.realpathSync.native(NodeOS.tmpdir()),"sine-check-"));
    try {
      NodeFS.chmodSync(output, 0o700);
      need(!output.startsWith(root+"/") && !root.startsWith(output+"/"),denied);
      return (await this.launch(root,id,args,"check",undefined,output,report))!==undefined;
    } finally {
      NodeFS.rmSync(output,{recursive:true,force:true});
    }
  }
  async contrast(root: string, id: string, plan: ProbePlan) {
    // Only the bundled transform is executable. No user text on argv,
    // file access, network, subprocesses or fallback outside Seatbelt.
    const program =
      "const run=(" +
      probeText.toString() +
      ");process.stdout.write(run(JSON.parse(require('node:fs').readFileSync(0,'utf8'))));";
    const result = await this.launch(
      root,
      id,
      ["--no-addons", "--disallow-code-generation-from-strings", "-e", program],
      "contrast",
      JSON.stringify(plan),
    );
    need(result !== undefined && result === probeText(plan), denied);
    return result;
  }
  stop(id: string) {
    this.running.get(id)?.();
  }
  close() {
    for (const stop of this.running.values()) stop();
  }
  private launch(
    root: string,
    id: string,
    argv: readonly string[],
    mode: "test" | "check" | "contrast",
    input?: string,
    output?: string,
    report?: (result: CheckReport) => void,
  ): Promise<string | undefined> {
    need(!this.running.has(id), invalid);
    const flags = invocation(root, argv, mode === "contrast",output);
    const child = NodeChildProcess.spawn(launcher, flags, {
      cwd: root,
      env: output ? {...env, TMPDIR:output} : env,
      shell: false,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return new Promise((resolve) => {
      let result = "",
        cancelled = false;
      const group = () => {
        if (child.pid)
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* Already reaped. */
          }
      };
      const cancel = () => {
        cancelled = true;
        group();
      };
      this.running.set(id, cancel);
      child.stdin.on("error", cancel);
      child.stdin.end(input);
      const timer = AbortSignal.timeout(mode === "check" ? 60000 : 6000);
      timer.addEventListener("abort", cancel, { once: true });
      // Never retain raw output from an untrusted project.
      const digest = report ? NodeCrypto.createHash("sha256") : null;
      if (digest) {
        child.stdout.on("data", (chunk: Buffer) => digest.update(chunk));
        child.stderr.on("data", (chunk: Buffer) => digest.update(chunk));
      }
      if (mode !== "check") child.stdout.setEncoding("utf8");
      child.stdout.on("data", (buf: string) => {
        if (mode === "check" || cancelled) return;
        if (result.length + buf.length > 8192) cancel();
        else result += buf;
      });
      child.stderr.resume();
      child.once("error", () => {
        cancelled = true;
      });
      child.once("exit", group);
      child.once("close", (code) => {
        timer.removeEventListener("abort", cancel);
        this.running.delete(id);
        if (digest && report) report({exitCode: cancelled ? null : code,outputDigest:digest.digest("hex")});
        resolve(!cancelled && code === 0 ? result : undefined);
      });
    });
  }
}
