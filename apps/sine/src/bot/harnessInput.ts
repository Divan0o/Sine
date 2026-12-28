import {
  trialTargets,
  trialVariants,
  trialRounds,
  trialLimits,
} from "../../../../packages/contracts/src/sineHarness.ts";
import { harnessText } from "../../../../divano/macos/native/botShared.mjs";
import { hash, invalid, need, protocolUUID, strictObject } from "./guards.ts";

export { harnessText };

// Shared by the cursor projection and by admission inside the dispatch
// transaction. Only the verdict leaves the daemon, never the binding stamps.
export const sourceStatusSql = `CASE
  WHEN json_type(j.scope_json,'$.project') IS NOT NULL OR j.status!='completed' OR json_type(j.scope_json,'$.harness') IS NOT NULL OR j.summary_md IS NULL THEN NULL
  WHEN NOT EXISTS(SELECT 1 FROM bots b WHERE b.bot_id=j.bot_id AND b.auth_generation=j.auth_generation
    AND b.provider_id=j.provider_id AND b.model_id=j.model_id AND b.connection_stamp=j.connection_stamp
    AND b.account_stamp=j.account_stamp AND j.account_stamp!='' AND j.connection_stamp!='') THEN 'stale'
  WHEN EXISTS(SELECT 1 FROM action_executions src WHERE src.job_id=j.job_id AND src.bot_id=j.bot_id
    AND src.auth_generation=j.auth_generation AND src.action_kind='provider.send'
    AND src.status='confirmed_success' AND coalesce(json_extract(src.receipt_json,'$.artifact'),'valid')='valid' AND json_extract(src.receipt_json,'$.reply')=j.summary_md)
    THEN 'available'
  ELSE 'unverified' END`;

export type Target = (typeof trialTargets)[number];
type TrialMode = "sequential" | "parallel";
type AdoptMode = "auto" | (typeof trialVariants)[number];
type TrialAction =
  | "provider.send"
  | "worktree.merge"
  | "file.delete"
  | "computer.use"
  | "external.send";

export type TrialInput = {
  engine: "model" | "deterministic";
  goal?: string;
  botId: string;
  generation: number;
  key: string;
  once: boolean;
  mode: TrialMode;
  k: 1 | 2;
  target: Target;
  adopt: AdoptMode;
  jobId?: string;
  draft?: string;
  material: string;
  checks: string[];
  routineId?: string;
  actions: TrialAction[];
};

const TARGETS = new Set<Target>(trialTargets);
const ENGINES = new Set<TrialInput["engine"]>(["deterministic", "model"]);
const MODES = new Set<TrialMode>(["sequential", "parallel"]);
const KS = new Set<1 | 2>(trialRounds);
const ADOPTS = new Set<AdoptMode>(["auto", ...trialVariants]);
const ACTIONS = new Set<TrialAction>([
  "provider.send",
  "worktree.merge",
  "file.delete",
  "computer.use",
  "external.send",
]);
const TRIAL_KEYS = new Set([
  "engine",
  "goal",
  "botId",
  "generation",
  "key",
  "once",
  "mode",
  "k",
  "target",
  "adopt",
  "jobId",
  "draft",
  "material",
  "checks",
  "routineId",
  "actions",
]);
const EVO_KEYS = new Set(["botId", "generation", "enabled"]);

function strictArray(v: unknown, max: number): unknown[] {
  need(
    Array.isArray(v) && Object.getPrototypeOf(v) === Array.prototype && v.length <= max,
    invalid,
  );
  const out: unknown[] = [];
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, i);
    need(d !== undefined && "value" in d && d.enumerable, invalid);
    out.push(d.value);
  }
  need(Reflect.ownKeys(v).length === v.length + 1, invalid);
  return out;
}

function uuid(v: unknown) {
  need(typeof v === "string" && protocolUUID(v), invalid);
  return v;
}
function owner(o: Record<string, unknown>) {
  const generation = o.generation;
  need(
    typeof generation === "number" && Number.isSafeInteger(generation) && generation >= 1,
    invalid,
  );
  return { botId: uuid(o.botId), generation };
}
function bool(v: unknown) {
  need(typeof v === "boolean", invalid);
  return v;
}

function pick<T extends string | number>(
  o: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<T>,
  fallback: T,
): T {
  if (!Object.hasOwn(o, key)) return fallback;
  const v = o[key];
  need((allowed as ReadonlySet<unknown>).has(v), invalid);
  return v as T;
}

function decodeChecks(o: Record<string, unknown>): string[] {
  if (!Object.hasOwn(o, "checks")) return [];
  const seen = new Set<string>();
  return strictArray(o.checks, trialLimits.checks).map((item) => {
    need(typeof item === "string" && item === item.trim() && !/[\r\n]/u.test(item), invalid);
    const v = harnessText(item, trialLimits.check);
    need(!seen.has(v), invalid);
    seen.add(v);
    return v;
  });
}

function decodeActions(o: Record<string, unknown>): TrialAction[] {
  if (!Object.hasOwn(o, "actions")) return [];
  const seen = new Set<TrialAction>();
  return strictArray(o.actions, ACTIONS.size).map((item) => {
    need((ACTIONS as ReadonlySet<unknown>).has(item) && !seen.has(item as TrialAction), invalid);
    const v = item as TrialAction;
    seen.add(v);
    return v;
  });
}

export function decodeTrial(input: unknown): TrialInput {
  const o = strictObject(input, TRIAL_KEYS);
  const target = pick(o, "target", TARGETS, "EXPERIENCE.md");
  const engine = pick(o, "engine", ENGINES, "deterministic");
  const hasGoal = Object.hasOwn(o, "goal");
  const hasDraft = Object.hasOwn(o, "draft");
  const hasJob = Object.hasOwn(o, "jobId");
  const hasRoutine = Object.hasOwn(o, "routineId");
  need(hasRoutine === (target === "prompt_template") && !(hasDraft && hasJob), invalid);
  need(
    engine === "model" ? hasGoal || hasDraft || hasJob : !hasGoal && (hasDraft || hasJob),
    invalid,
  );
  const out: TrialInput = {
    engine,
    ...owner(o),
    key: uuid(o.key),
    once: Object.hasOwn(o, "once") ? bool(o.once) : false,
    mode: pick(o, "mode", MODES, "parallel"),
    k: pick(o, "k", KS, 1),
    target,
    adopt: pick(o, "adopt", ADOPTS, "auto"),
    material: Object.hasOwn(o, "material") ? harnessText(o.material, trialLimits.input) : "",
    checks: decodeChecks(o),
    actions: decodeActions(o),
  };
  if (hasJob) out.jobId = uuid(o.jobId);
  else if (hasDraft) out.draft = harnessText(o.draft, trialLimits.input);
  if (hasGoal) out.goal = harnessText(o.goal, trialLimits.input);
  if (engine === "model") need(out.adopt === "auto" && !out.actions.length, invalid);
  if (hasRoutine) out.routineId = uuid(o.routineId);
  return out;
}

// Keep pre-v3 idempotency keys valid when the engine is omitted.
export function requestHash(p: TrialInput) {
  return hash(JSON.stringify({ ...p, engine: p.engine === "model" ? p.engine : undefined }));
}

export function decodeEvo(input: unknown): { botId: string; generation: number; enabled: boolean } {
  const o = strictObject(input, EVO_KEYS);
  return { ...owner(o), enabled: bool(o.enabled) };
}
