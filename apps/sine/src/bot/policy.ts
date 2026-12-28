import type { BotStore } from "./store.ts";
export type Level = "L0_READONLY" | "L1A_FILE_IO" | "L1B_SANDBOX_EXEC";

const DEFAULT_LIMIT = 4;
const MIN_LIMIT = 1;
const MAX_LIMIT = 8;
const MIN_DEPTH = 1;
const MAX_DEPTH = 2;

const LEVEL_RANK = new Map<string, number>([
  ["L0_READONLY", 0],
  ["L1A_FILE_IO", 1],
  ["L1B_SANDBOX_EXEC", 2],
]);

function getRank(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  return LEVEL_RANK.get(value) ?? null;
}

export function usedBudget(s: BotStore, root: string) {
  return s.get<{ n: number }>(
    "SELECT count(*) n FROM job_runs WHERE root_job_id=? AND parent_job_id IS NOT NULL",
    root,
  )!.n;
}

export function intersectTier(a: Level, b: Level): Level {
  const x = getRank(a),
    y = getRank(b);
  return x === null || y === null ? "L0_READONLY" : x <= y ? a : b;
}

function isValidId(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed === value;
}

// The count is cumulative for a root, including already-finished workers.
export function fitsBudget(depth: number, count: number, limit = DEFAULT_LIMIT, additional = 1) {
  return (
    Number.isSafeInteger(depth) &&
    depth >= MIN_DEPTH &&
    depth <= MAX_DEPTH &&
    Number.isSafeInteger(count) &&
    count >= 0 &&
    Number.isSafeInteger(additional) &&
    additional > 0 &&
    Number.isSafeInteger(limit) &&
    limit >= MIN_LIMIT &&
    limit <= MAX_LIMIT &&
    count + additional <= limit
  );
}
export function planHandoff(input: {
  caller: Level;
  target: Level;
  requested?: Level | undefined;
  ancestors: readonly string[];
  targetId: string;
  count: number;
  limit?: number | undefined;
}): { effective: Level; escalation: boolean; depth: number } | null {
  if (typeof input !== "object" || input === null) {
    return null;
  }

  const callerRank = getRank(input.caller);
  const targetRank = getRank(input.target);
  if (callerRank === null || targetRank === null) {
    return null;
  }

  if (!Array.isArray(input.ancestors)) {
    return null;
  }
  const depth = input.ancestors.length;
  if (!fitsBudget(depth, input.count, input.limit, 1)) return null;

  const seen = new Set<string>();
  for (let i = 0; i < depth; i += 1) {
    const id: unknown = input.ancestors[i];
    if (!isValidId(id) || seen.has(id)) {
      return null;
    }
    seen.add(id);
  }

  if (!isValidId(input.targetId) || seen.has(input.targetId)) {
    return null;
  }

  const intersection: Level = callerRank <= targetRank ? input.caller : input.target;

  if (input.requested === undefined) {
    return { effective: intersection, escalation: false, depth };
  }

  const requestedRank = getRank(input.requested);
  if (requestedRank === null || requestedRank > targetRank) {
    return null;
  }

  if (requestedRank > callerRank) {
    return { effective: intersection, escalation: true, depth };
  }

  return { effective: input.requested, escalation: false, depth };
}
