// Synchronous, descriptor-level IO during BEGIN IMMEDIATE cannot yield to other jobs.
// The child is staged with a private stdin pipe that stays open until approval.
export * as NodeChildProcess from "node:child_process";
export * as NodeCrypto from "node:crypto";
export * as NodeOS from "node:os";
export * as NodeNet from "node:net";
// Wall-clock deadline for native sockets and short-lived grants. Detach the
// listener on teardown so pending deadlines never retain a session or its peer.
export function deadline(ms: number, expire: () => void): () => void {
  const signal = AbortSignal.timeout(ms);
  signal.addEventListener("abort", expire, { once: true });
  return () => signal.removeEventListener("abort", expire);
}
export * as NodeFS from "node:fs";
export { default as NodePath } from "node:path";
export * as NodeSqlite from "node:sqlite";
// The private HTTPS listener pins a native descriptor and owns its TLS sockets.
export * as NodeHttp from "node:http";
export * as NodeHttps from "node:https";
