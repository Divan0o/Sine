import { isTailscaleIpv4Address } from "@t3tools/tailscale";
import { NodeChildProcess, NodeCrypto, NodeFS, NodeNet, NodeOS } from "../bot/platform.ts";
import { pairLifetime, tailName } from "../../../../divano/macos/native/remotePolicy.mjs";
import { nativeHelper } from "../bot/nativeHelper.ts";
import { localError, need } from "../bot/guards.ts";

export const disconnected = "未能核实 Tailscale 私网，远程审批已关闭。请检查本机客户端和网络。";
export const noCertificate =
  "未能核实私网 HTTPS 证书。请检查 Tailscale 的 MagicDNS、HTTPS 和证书权限。";
export const bindFailed = "无法将远程审批锁定到私网接口，监听已关闭。";
const cli = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
type Interfaces = ReturnType<typeof NodeOS.networkInterfaces>;
export type Endpoint = { name: string; address: string; dns: string; node: string };

export const preflightStages = ["client", "connection", "certificate", "activation"] as const;
export type PreflightStageId = (typeof preflightStages)[number];
export type PreflightStageStatus = "passed" | "blocked" | "pending" | "unchecked";
export const preflightCodes = [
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
] as const;
export type PreflightCode = (typeof preflightCodes)[number];
export type PreflightStage = {
  id: PreflightStageId;
  status: PreflightStageStatus;
  code: PreflightCode;
};
export type PreflightResult = {
  status: "blocked" | "pending";
  code: PreflightCode;
  blockedStage?: PreflightStageId;
  checkedAt: number;
  stages: PreflightStage[];
};

export function isTailAddress(value: unknown): value is string {
  return typeof value === "string" && NodeNet.isIPv4(value) && isTailscaleIpv4Address(value);
}

function classifyOwner(
  address: string,
  interfaces: Interfaces,
):
  | { ok: true; name: string }
  | { ok: false; code: "interface_missing" | "interface_conflict" | "interface_invalid" } {
  const matches = Object.entries(interfaces).flatMap(([name, rows]) =>
    (rows ?? []).filter((row) => row.address === address).map((row) => ({ name, row })),
  );
  if (matches.length === 0) return { ok: false, code: "interface_missing" };
  if (matches.length > 1) return { ok: false, code: "interface_conflict" };
  const match = matches[0]!;
  if (match.row.internal || match.row.family !== "IPv4" || !/^utun[0-9]+$/u.test(match.name)) {
    return { ok: false, code: "interface_invalid" };
  }
  return { ok: true, name: match.name };
}

function owner(address: string, interfaces: Interfaces) {
  const result = classifyOwner(address, interfaces);
  return result.ok ? result.name : null;
}

type Identity = {
  BackendState?: unknown;
  Self?: {
    Online?: unknown;
    ID?: unknown;
    DNSName?: unknown;
    TailscaleIPs?: unknown;
    Expired?: unknown;
  };
  CertDomains?: unknown;
};
type EndpointOutcome =
  | { ok: true; endpoint: Endpoint }
  | { ok: false; stage: "connection" | "certificate"; code: PreflightCode };

export function classifyEndpoint(status: unknown, interfaces: Interfaces): EndpointOutcome {
  if (typeof status !== "object" || status === null || Array.isArray(status)) {
    return { ok: false, stage: "connection", code: "status_invalid" };
  }
  const identity = status as Identity;
  if (identity.BackendState === "NeedsLogin" || identity.BackendState === "NeedsMachineAuth") {
    return { ok: false, stage: "connection", code: "needs_login" };
  }
  if (identity.BackendState !== "Running") {
    return {
      ok: false,
      stage: "connection",
      code: typeof identity.BackendState === "string" ? "client_stopped" : "status_invalid",
    };
  }
  const peer = identity.Self;
  if (typeof peer !== "object" || peer === null || Array.isArray(peer)) {
    return { ok: false, stage: "connection", code: "status_invalid" };
  }
  if (peer.Expired === true) {
    return { ok: false, stage: "connection", code: "node_expired" };
  }
  if (peer.Online !== true) {
    return { ok: false, stage: "connection", code: "node_offline" };
  }
  if (typeof peer.ID !== "string" || peer.ID.length === 0 || !Array.isArray(peer.TailscaleIPs)) {
    return { ok: false, stage: "connection", code: "status_invalid" };
  }
  const addresses = peer.TailscaleIPs.filter(isTailAddress);
  if (addresses.length === 0) {
    return { ok: false, stage: "connection", code: "no_ipv4" };
  }
  if (addresses.length > 1) {
    return { ok: false, stage: "connection", code: "address_conflict" };
  }
  const address = addresses[0]!;
  const nic = classifyOwner(address, interfaces);
  if (!nic.ok) {
    return { ok: false, stage: "connection", code: nic.code };
  }
  const dns =
    typeof peer.DNSName === "string" ? peer.DNSName.toLowerCase().replace(/\.$/u, "") : "";
  if (!tailName(dns)) {
    return { ok: false, stage: "certificate", code: "dns_missing" };
  }
  if (!Array.isArray(identity.CertDomains) || !identity.CertDomains.includes(dns)) {
    return { ok: false, stage: "certificate", code: "cert_domain_missing" };
  }
  return { ok: true, endpoint: { name: nic.name, address, dns, node: peer.ID } };
}

export function buildPreflight(
  outcome:
    | { ok: true }
    | { ok: false; stage: "client" | "connection" | "certificate"; code: PreflightCode }
    | { ok: false; stage: "policy"; code: "policy_denied" },
  checkedAt: number,
): PreflightResult {
  if (outcome.ok) {
    return {
      status: "pending",
      code: "ready_to_enable",
      checkedAt,
      stages: [
        { id: "client", status: "passed", code: "client_verified" },
        { id: "connection", status: "passed", code: "connection_verified" },
        { id: "certificate", status: "pending", code: "cert_pending_enable" },
        { id: "activation", status: "pending", code: "activation_pending_enable" },
      ],
    };
  }
  if (outcome.stage === "policy") {
    return {
      status: "blocked",
      code: outcome.code,
      checkedAt,
      stages: preflightStages.map((id) => ({
        id,
        status: "unchecked",
        code: "stage_unchecked",
      })),
    };
  }
  const blockedIndex = preflightStages.indexOf(outcome.stage);
  return {
    status: "blocked",
    code: outcome.code,
    blockedStage: outcome.stage,
    checkedAt,
    stages: preflightStages.map((id, index): PreflightStage => {
      if (index < blockedIndex) {
        return {
          id,
          status: "passed",
          code: id === "client" ? "client_verified" : "connection_verified",
        };
      }
      if (index === blockedIndex) {
        return { id, status: "blocked", code: outcome.code };
      }
      return { id, status: "unchecked", code: "stage_unchecked" };
    }),
  };
}

export function endpoint(status: Identity, interfaces: Interfaces): Endpoint {
  const result = classifyEndpoint(status, interfaces);
  if (result.ok) return result.endpoint;
  throw localError(result.stage === "certificate" ? noCertificate : disconnected);
}

export function stillBound(bound: Endpoint, interfaces: Interfaces) {
  return isTailAddress(bound.address) && owner(bound.address, interfaces) === bound.name;
}
export function identical(a: Endpoint, b: Endpoint) {
  return a.name === b.name && a.address === b.address && a.dns === b.dns && a.node === b.node;
}

type ExecFailure = "aborted" | "timeout" | "failed";
type ExecResult = { ok: true; out: Buffer } | { ok: false; reason: ExecFailure };
type BinaryCheck =
  | { ok: true; pin: string }
  | { ok: false; code: "unsupported_platform" | "client_missing" | "client_invalid" };
export type TailnetDeps = {
  platform: () => NodeJS.Platform;
  realpath: (path: string) => string;
  lstat: (path: string) => {
    isFile(): boolean;
    mode: bigint;
    dev: bigint;
    ino: bigint;
    ctimeNs: bigint;
  };
  interfaces: () => Interfaces;
  run: (
    command: string,
    args: string[],
    timeout: number,
    signal: AbortSignal,
  ) => Promise<ExecResult>;
};

// The Mac client also hosts a GUI. Never search PATH, invoke a shell, use Serve,
// or expose cert output in argv, stderr, application logs or a temporary file.
function runCommand(
  command: string,
  args: string[],
  timeout: number,
  signal: AbortSignal,
): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    if (signal.aborted) {
      resolve({ ok: false, reason: "aborted" });
      return;
    }
    NodeChildProcess.execFile(
      command,
      args,
      {
        cwd: "/",
        signal,
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024,
        encoding: "buffer",
        env: { PATH: "/usr/bin:/bin", HOME: NodeOS.homedir(), TAILSCALE_BE_CLI: "1" },
      },
      (err, out) => {
        if (!err) {
          resolve({ ok: true, out });
          return;
        }
        out?.fill(0);
        const execErr = err as { code?: unknown; killed?: unknown; name?: unknown };
        if (signal.aborted || execErr.name === "AbortError" || execErr.code === "ABORT_ERR") {
          resolve({ ok: false, reason: "aborted" });
        } else if (execErr.code === "ETIMEDOUT" || execErr.killed === true) {
          resolve({ ok: false, reason: "timeout" });
        } else {
          resolve({ ok: false, reason: "failed" });
        }
      },
    );
  });
}

const defaultDeps: TailnetDeps = {
  platform: () => NodeOS.platform(),
  realpath: (path) => NodeFS.realpathSync.native(path),
  lstat: (path) => NodeFS.lstatSync(path, { bigint: true }),
  interfaces: () => NodeOS.networkInterfaces(),
  run: runCommand,
};

const codesignArgs = [
  "--verify",
  "--strict",
  '-R=anchor apple generic and certificate leaf[subject.OU] = "W5364U7YZB"',
  cli,
];

function isMissingError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// Tailscale emits the leaf and any intermediate certificates, then the key.
// Do not retain CLI output, including on parser, time, identity or key mismatch.
export function certificateMaterial(pem: Buffer, bound: Endpoint, now: number) {
  try {
    const start = pem.lastIndexOf("-----BEGIN ", pem.indexOf("PRIVATE KEY-----"));
    need(start > 0 && pem.indexOf("-----BEGIN CERTIFICATE-----") === 0, noCertificate);
    const cert = pem.subarray(0, start);
    const key = pem.subarray(start);
    const leaf = new NodeCrypto.X509Certificate(cert);
    need(
      leaf.checkHost(bound.dns, { wildcards: false, subject: "never" }) === bound.dns &&
        leaf.validFromDate.getTime() <= now &&
        leaf.validToDate.getTime() > now + pairLifetime &&
        leaf.checkPrivateKey(NodeCrypto.createPrivateKey(key)),
      noCertificate,
    );
    return {
      cert: Buffer.from(cert),
      key: Buffer.from(key),
      expiresAt: leaf.validToDate.getTime(),
    };
  } catch {
    throw localError(noCertificate);
  } finally {
    pem.fill(0);
  }
}

export class MacTailnet {
  private readonly helper = nativeHelper("SineTailnet", bindFailed);
  private pin: string | undefined;
  private readonly clock: () => number;
  private readonly deps: TailnetDeps;
  constructor(clock: () => number, deps?: Partial<TailnetDeps>) {
    this.clock = clock;
    this.deps = { ...defaultDeps, ...deps };
  }
  private classifyBinary(): BinaryCheck {
    if (this.deps.platform() !== "darwin") {
      return { ok: false, code: "unsupported_platform" };
    }
    try {
      if (this.deps.realpath(cli) !== cli) return { ok: false, code: "client_invalid" };
      const st = this.deps.lstat(cli);
      if (!st.isFile() || (st.mode & 0o022n) !== 0n) {
        return { ok: false, code: "client_invalid" };
      }
      return { ok: true, pin: [st.dev, st.ino, st.ctimeNs].join("/") };
    } catch (error) {
      return { ok: false, code: isMissingError(error) ? "client_missing" : "client_invalid" };
    }
  }
  private currentBinary() {
    const check = this.classifyBinary();
    need(check.ok, disconnected);
    return check.pin;
  }
  private async execute(
    command: string,
    args: string[],
    timeout: number,
    signal: AbortSignal,
    issue: string,
  ) {
    const result = await this.deps.run(command, args, timeout, signal);
    if (!result.ok) throw localError(issue);
    return result.out;
  }
  async preflight(signal: AbortSignal): Promise<PreflightResult> {
    need(!signal.aborted, disconnected);
    const binary = this.classifyBinary();
    if (!binary.ok) {
      this.pin = undefined;
      return buildPreflight({ ok: false, stage: "client", code: binary.code }, this.clock());
    }
    if (this.pin !== binary.pin) {
      const signed = await this.deps.run("/usr/bin/codesign", codesignArgs, 4000, signal);
      need(!signal.aborted, disconnected);
      if (!signed.ok) {
        this.pin = undefined;
        return buildPreflight(
          {
            ok: false,
            stage: "client",
            code:
              signed.reason === "timeout" ? "client_signature_timeout" : "client_signature_failed",
          },
          this.clock(),
        );
      }
      signed.out.fill(0);
      const afterSign = this.classifyBinary();
      if (!afterSign.ok || afterSign.pin !== binary.pin) {
        this.pin = undefined;
        return buildPreflight(
          {
            ok: false,
            stage: "client",
            code: afterSign.ok ? "client_changed" : afterSign.code,
          },
          this.clock(),
        );
      }
      this.pin = binary.pin;
    }
    const status = await this.deps.run(cli, ["status", "--json", "--peers=false"], 1800, signal);
    need(!signal.aborted, disconnected);
    if (!status.ok) {
      return buildPreflight(
        {
          ok: false,
          stage: "connection",
          code: status.reason === "timeout" ? "status_timeout" : "status_failed",
        },
        this.clock(),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(status.out.toString("utf8"));
    } catch {
      return buildPreflight(
        { ok: false, stage: "connection", code: "status_invalid" },
        this.clock(),
      );
    } finally {
      status.out.fill(0);
    }
    const afterStatus = this.classifyBinary();
    if (!afterStatus.ok || afterStatus.pin !== binary.pin) {
      this.pin = undefined;
      return buildPreflight(
        {
          ok: false,
          stage: "client",
          code: afterStatus.ok ? "client_changed" : afterStatus.code,
        },
        this.clock(),
      );
    }
    const outcome = classifyEndpoint(parsed, this.deps.interfaces());
    if (!outcome.ok) {
      return buildPreflight(outcome, this.clock());
    }
    return buildPreflight({ ok: true }, this.clock());
  }
  async inspect(signal: AbortSignal): Promise<Endpoint> {
    const pin = this.currentBinary();
    if (this.pin !== pin) {
      const signed = await this.execute(
        "/usr/bin/codesign",
        codesignArgs,
        4000,
        signal,
        disconnected,
      );
      signed.fill(0);
      need(this.currentBinary() === pin, disconnected);
      this.pin = pin;
    }
    const status = await this.execute(
      cli,
      ["status", "--json", "--peers=false"],
      1800,
      signal,
      disconnected,
    );
    try {
      return endpoint(JSON.parse(status.toString("utf8")), this.deps.interfaces());
    } finally {
      status.fill(0);
    }
  }
  connected(bound: Endpoint) {
    return stillBound(bound, this.deps.interfaces());
  }
  async certificate(bound: Endpoint, signal: AbortSignal) {
    need(this.pin === this.currentBinary() && this.connected(bound), disconnected);
    await this.helper.prepare(signal);
    need(this.pin === this.currentBinary() && this.connected(bound), disconnected);
    const pem = await this.execute(
      cli,
      ["cert", "--cert-file=-", "--key-file=-", bound.dns],
      26000,
      signal,
      noCertificate,
    );
    return certificateMaterial(pem, bound, this.clock());
  }
  bind(server: NodeNet.Server, bound: Endpoint) {
    // Node has no public IP_BOUND_IF option. Pin the inherited descriptor
    // before the first accept, and fail closed on a runtime without this fd.
    const fd = (server as { _handle?: { fd?: number } })._handle?.fd;
    need(fd !== undefined && Number.isInteger(fd) && fd >= 3 && this.connected(bound), bindFailed);
    const helper = this.helper.ready();
    const r = NodeChildProcess.spawnSync(helper, [bound.name, bound.address], {
      cwd: "/",
      env: {},
      stdio: ["ignore", "ignore", "ignore", fd],
      timeout: 750,
      killSignal: "SIGKILL",
    });
    need(r.status === 0 && !r.error && this.helper.ready() === helper, bindFailed);
  }
}
