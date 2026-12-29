import { AgentControl } from "./agentControl.ts";
import { createCard, updateCard } from "./draftCards.ts";
import { jobFor as attachmentJob } from "./domain.ts";
import { stageAttachment, verifiedImages } from "./attachments.ts";
import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthFilesystemWriteScope,
  ProviderDriverKind,
  SineBotRpcGroup,
} from "@t3tools/contracts";
import * as Config from "effect/Config";
import * as Schedule from "effect/Schedule";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ServerConfig } from "../../../server/src/config.ts";
import { ProviderRegistry } from "../../../server/src/provider/ProviderRegistry.ts";
import type { AuthenticatedSession } from "../../../server/src/auth/EnvironmentAuth.ts";
import { extract, saveSkill, skills } from "./skills.ts";
import { cancelTrial, setEvoEnabled, startTrial } from "./harness.ts";
import { botViews, listJobs, jobDetail, pending, listTrials, getTrial } from "./projections.ts";
import { initialize } from "./initialize.ts";
import { projectLayers } from "./projectLayers.ts";
import { dispatchCode } from "./codeJob.ts";
import { proposeWorkerPatch } from "./workerPatch.ts";
import { projectDetail, type ProjectPreview } from "./coordinator.ts";
import { configureTrigger, submitLive, resolveLive, listRounds } from "./forms.ts";
import { delegate } from "./handoff.ts";
import { BotEngine } from "./orchestrator.ts";
import {
  createBot,
  renameBot,
  editLink,
  reorder,
  historyOf,
  sendTurn,
  setPreferences,
} from "./workbench.ts";
import { botFor } from "./domain.ts";
import { moveTask, trackPage, searchTasks } from "./taskOrder.ts";
import { TextProvider } from "./provider.ts";
import { need, safeIssue, stale } from "./guards.ts";
import {
  botIssueCode,
  botRpcAccess,
  hasBotRpcAccess,
} from "../../../../divano/macos/native/botShared.mjs";

import { credentials } from "../remote/credentials.ts";
import { RemoteApproval } from "../remote/listener.ts";

type BotRpcMethod = keyof typeof botRpcAccess;
type Service = {
  agents: AgentControl;
  remote: RemoteApproval;
  engine: BotEngine;
  refresh: Effect.Effect<void>;
};
export class BotService extends Context.Service<BotService, Service | null>()(
  "@sine/mac-build/bot/rpc/BotService",
) {}
export const layer = Layer.effect(
  BotService,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const registry = yield* ProviderRegistry;
    const binary = yield* Config.String("SINE_BOT_CODEX").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
    );
    const build = yield* Config.String("SINE_BOT_BUILD").pipe(
      Config.withDefault(""),
      Config.orElse(() => Config.succeed("")),
    );
    const provider = new TextProvider(config.baseDir, binary);
    const refresh = Effect.gen(function* () {
      // Publish a single snapshot, even if one driver is offline. Never
      // retain the previous account's models after a failed refresh.
      const models = (driver: "codex" | "antigravity") =>
        registry.refresh(ProviderDriverKind.make(driver)).pipe(
          Effect.map((rows) => rows.filter((p) => p.driver === driver)),
          Effect.orElseSucceed(() => []),
        );
      const codex = yield* models("codex");
      const agy = yield* models("antigravity");
      provider.providers = [...codex, ...agy];
    });
    const engine = yield* Effect.acquireRelease(
      Effect.sync(() => {
        try {
          return new BotEngine(config.baseDir, provider, Date.now, build);
        } catch {
          return null;
        }
      }),
      (e) => Effect.sync(() => e?.close()),
    );
    if (!engine) return null;
    provider.progress = (id, body) => engine.stream(id, body);
    const projects = yield* projectLayers(engine.s.root, (parent) =>
      engine.s.ownsVault(parent),
    ).pipe(Effect.orElseSucceed(() => null));
    const cliTool = yield* Config.String("SINE_BOT_CLI").pipe(
      Config.withDefault(""),
      Effect.orElseSucceed(() => ""),
    );
    const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
    const ready = yield* Effect.tryPromise({
      try: (signal) =>
        initialize(
          engine,
          projects,
          cliTool,
          (abort) => runPromise(refresh, { signal: abort }),
          signal,
        ),
      catch: safeIssue,
    }).pipe(Effect.orElseSucceed(() => false));
    if (!ready) return null;
    // Failed checkpoint saves must leave the worker alive until expiry.
    yield* Effect.try({ try: () => engine.tick(), catch: safeIssue }).pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced("5 seconds")),
      Effect.forkScoped,
    );
    yield* Effect.gen(function* () {
      const queued = yield* Effect.try({ try: () => engine.routines.collect(), catch: safeIssue });
      if (queued.length) {
        yield* refresh;
        yield* Effect.try({
          try: () => {
            for (const row of queued) engine.begin(row.job_id);
          },
          catch: safeIssue,
        });
      }
    }).pipe(Effect.ignore, Effect.repeat(Schedule.spaced("1 second")), Effect.forkScoped);
    const auth = yield* credentials;
    const remote = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new RemoteApproval(
            { engine, refresh: (signal) => runPromise(refresh, { signal }) },
            auth,
          ),
      ),
      (r) => Effect.sync(() => r.close()),
    );
    const agents = yield* Effect.acquireRelease(
      Effect.sync(() => new AgentControl(engine, (signal) => runPromise(refresh, { signal }))),
      (control) => Effect.sync(() => control.close()),
    );
    return { engine, refresh, remote, agents };
  }),
);
export function botHandlers(
  service: Service | null,
  session: AuthenticatedSession,
  localTransport = false,
) {
  const allowed =
    localTransport === true &&
    session.method === "browser-session-cookie" &&
    session.subject === "one-time-token" &&
    Array.isArray(session.scopes) &&
    session.scopes.includes(AuthOrchestrationOperateScope) &&
    session.scopes.includes(AuthFilesystemWriteScope);
  const desktop = allowed && session.scopes.includes(AuthAccessWriteScope);
  const engine = allowed ? service?.engine : undefined;
  const permit = (method: BotRpcMethod) =>
    (botRpcAccess[method] === "desktop" ? desktop : allowed) &&
    hasBotRpcAccess(method, session, localTransport);
  const manage = (method: Parameters<RemoteApproval["manage"]>[0]) => (input: unknown) =>
    service && desktop && hasBotRpcAccess(`remote.${method}`, session, localTransport)
      ? Effect.tryPromise({
          try: (signal) => service.remote.manage(method, input, signal),
          catch: safeIssue,
        }).pipe(Effect.orElseSucceed(() => ({ ok: false, issue: "unavailable" })))
      : Effect.succeed({ ok: false, issue: "unavailable" });
  const run = Effect.fn("BotService.run")(function* (
    method: BotRpcMethod,
    fn: (
      e: BotEngine,
      signal: AbortSignal,
    ) => string | void | Promise<void | string | ProjectPreview>,
    check = true,
  ) {
    if (!engine || !service) return { ok: false, issue: "unavailable" };
    if (!permit(method)) return { ok: false, issue: botIssueCode(stale) };
    if (check) yield* service.refresh;
    return yield* Effect.tryPromise({
      try: async (signal) => fn(engine, signal),
      catch: (error) => safeIssue(error),
    }).pipe(
      Effect.match({
        onSuccess: (id) =>
          typeof id === "object"
            ? { ok: true, preflight: id }
            : id
              ? { ok: true, id }
              : { ok: true },
        onFailure: (message) => ({ ok: false, issue: botIssueCode(message) }),
      }),
    );
  });
  const read = <A>(method: BotRpcMethod, fn: (e: BotEngine) => A) =>
    engine && permit(method)
      ? Effect.try({ try: () => fn(engine), catch: safeIssue }).pipe(
          Effect.orElseSucceed(() => null),
        )
      : Effect.succeed(null);
  return SineBotRpcGroup.toLayer(
    SineBotRpcGroup.of({
      "remote.getStatus": manage("getStatus"),
      "remote.createPairSession": manage("createPairSession"),
      "remote.listDevices": manage("listDevices"),
      "remote.revokeDevice": manage("revokeDevice"),
      "workbench.startProject": (p) =>
        run("workbench.startProject", (e, signal) => e.coordinator.request(p, signal)),
      "workbench.getProject": (p) => read("workbench.getProject", (e) => projectDetail(e, p.root)),
      "workbench.confirmPlan": (p) =>
        run("workbench.confirmPlan", (e, signal) => e.coordinator.decide("plan", p, signal)),
      "workbench.resolveProject": (p) =>
        run("workbench.resolveProject", (e, signal) => e.coordinator.decide("resolve", p, signal)),
      "workbench.setProjectState": (p) =>
        run(
          "workbench.setProjectState",
          (e, signal) => e.coordinator.decide("state", p, signal),
          !!p && Object.getOwnPropertyDescriptor(p, "choice")?.value === "resume",
        ),
      "workbench.previewImage": (p) =>
        read("workbench.previewImage", (e) => {
          const ticket = pending(e.s, e.clock()).find(
            (t) => t.id === p.ticketId && t.kind === "provider.send",
          );
          need(ticket, stale);
          const item = verifiedImages(e.s, attachmentJob(e.s, ticket.jobId))[p.index];
          need(item, stale);
          return {
            name: item.name,
            digest: item.digest,
            base64: Buffer.from(item.data).toString("base64"),
          };
        }),
      "workbench.stageAttachment": (p) =>
        read("workbench.stageAttachment", (e) => stageAttachment(e.s, p, e.clock())),
      "workbench.proposePatch": (p) =>
        run("workbench.proposePatch", (e, signal) => proposeWorkerPatch(e, p, signal)),
      "workbench.configureTrigger": (p) =>
        run("workbench.configureTrigger", (e) => configureTrigger(e, p), false),
      "workbench.submitForm": (p) =>
        run("workbench.submitForm", (e, signal) => submitLive(e, p, signal)),
      "workbench.resolveForm": (p) =>
        run(
          "workbench.resolveForm",
          (e, signal) => resolveLive(e, p, signal),
          !p || Object.getOwnPropertyDescriptor(p, "accept")?.value !== false,
        ),
      "workbench.retryForm": (p) =>
        run("workbench.retryForm", (e, signal) => resolveLive(e, p, signal)),
      "workbench.listRounds": (p) =>
        read("workbench.listRounds", (e) => listRounds(e.s, p.cardId, p.offset)),
      "workbench.manage": (p) =>
        run(
          "workbench.manage",
          async (_, signal) => JSON.stringify(await service!.agents.manage(p.op, p.data, signal)),
          false,
        ),
      "workbench.createCard": (p) => run("workbench.createCard", (e) => createCard(e, p), false),
      "workbench.updateCard": (p) => run("workbench.updateCard", (e) => updateCard(e, p), false),
      "workbench.create": (p) => run("workbench.create", (e) => createBot(e, p)),
      "workbench.rename": (p) => run("workbench.rename", (e) => renameBot(e, p), false),
      "workbench.track": (p) => read("workbench.track", (e) => trackPage(e, p)),
      "workbench.move": (p) =>
        run(
          "workbench.move",
          (e) => {
            moveTask(e, p);
          },
          false,
        ),
      "workbench.search": (p) => read("workbench.search", (e) => searchTasks(e, p.query)),
      "workbench.reconnect": (p) =>
        run("workbench.reconnect", (e) => e.reconnectBot(p.botId, p.generation)),
      "workbench.reorder": (p) =>
        run(
          "workbench.reorder",
          (e) => {
            reorder(e, p.ids, p.expected_order);
          },
          false,
        ),
      "workbench.link": (p) =>
        run(
          "workbench.link",
          (e) => {
            editLink(e, p.upstream, p.downstream, p.remove);
          },
          false,
        ),
      "workbench.send": (p) => run("workbench.send", (e) => sendTurn(e, p)),
      "workbench.history": (p) =>
        read("workbench.history", (e) => historyOf(e, p.jobId, p.beforeId)),
      "workbench.preferences": (p) =>
        run(
          "workbench.preferences",
          (e) => {
            setPreferences(e, p);
          },
          false,
        ),
      "workbench.info": (p) =>
        read("workbench.info", (e) => {
          const pref = e.s.settings();
          return {
            root: pref.bots_root,

            folder: p.botId ? e.s.vault(botFor(e.s, p.botId)) : "",
          };
        }),
      "bots.list": () => read("bots.list", (e) => botViews(e.s)),
      "bots.get": ({ botId }) => read("bots.get", (e) => botViews(e.s, botId)[0] ?? null),
      "bots.syncMarkdownFiles": (p) =>
        run("bots.syncMarkdownFiles", (e) => e.syncMarkdownFiles(p.botId, p.generation), false),
      "jobs.list": (p) => read("jobs.list", (e) => listJobs(e.s, p)),
      "jobs.get": ({ jobId }) => read("jobs.get", (e) => jobDetail(e.s, jobId)),
      "approvals.listPending": () =>
        read("approvals.listPending", (e) =>
          e.s.tx(() => ({ ...e.s.cursor(), data: pending(e.s, e.clock()) })),
        ),
      "approvals.revokeByJob": (p) =>
        run("approvals.revokeByJob", (e) => e.revokeByJob(p.jobId, p.ticketId), false),
      "bots.create": (input) => run("bots.create", (e) => e.configure(input)),
      "bots.update": (input) =>
        run("bots.update", (e) => e.configure(input, input.id, input.generation)),
      "bots.updateUiSynth": (input) =>
        run("bots.updateUiSynth", (e) => e.updateUiSynth(input), false),
      "bots.setEvoEnabled": (p) => run("bots.setEvoEnabled", (e) => setEvoEnabled(e, p), false),
      // Only model enrollment defers the live refresh to the L3 approval.
      // Offline trials retain their existing cold-start binding check.
      "harness.startTrial": (p) =>
        run(
          "harness.startTrial",
          (e) => startTrial(e, p),
          !p || Object.getOwnPropertyDescriptor(p, "engine")?.value !== "model",
        ),
      "harness.cancelTrial": ({ trialId }) =>
        run("harness.cancelTrial", (e) => cancelTrial(e, trialId), false),
      "harness.listTrials": (p) => read("harness.listTrials", (e) => listTrials(e.s, p)),
      "harness.getTrial": ({ trialId }) => read("harness.getTrial", (e) => getTrial(e.s, trialId)),
      "bots.setStatus": (input) => run("bots.setStatus", (e) => e.setStatus(input), false),
      "jobs.dispatchCode": (input) => run("jobs.dispatchCode", (e) => dispatchCode(e, input)),
      "jobs.handoff": (input) => run("jobs.handoff", (e) => delegate(e, input)),
      "jobs.grantCli": (input) => run("jobs.grantCli", (e) => e.grantCli(input.jobId)),
      "jobs.dispatch": (input) => run("jobs.dispatch", (e) => e.dispatch(input)),
      "jobs.cancel": (input) =>
        run(
          "jobs.cancel",
          (e) => e.cancel(input.jobId, input.includeIndependent, input.expected),
          false,
        ),
      "approvals.decide": (input) =>
        run(
          "approvals.decide",
          (e) => {
            const result = e.decide(input);
            need(result.outcome !== "revoked", stale);
            return result.jobId;
          },
          input.decision === "approve",
        ),
      "jobs.verifyUnknownAction": (input) =>
        run(
          "jobs.verifyUnknownAction",
          (e, signal) =>
            e.verifyJob(input.jobId, input.actionId, input.attempt, input.choice, signal),
          input.choice !== "abort",
        ),
      "bots.setAutoTrigger": (input) =>
        run("bots.setAutoTrigger", (e) => e.routines.arm(input), false),
      "routines.upsert": (input) => run("routines.upsert", (e) => e.routines.upsert(input), false),
      "routines.list": () => read("routines.list", (e) => e.routines.list()),
      "routines.setEnabled": (input) =>
        run("routines.setEnabled", (e) => e.routines.setEnabled(input.id, input.enabled), false),
      "routines.triggerNow": (input) =>
        run("routines.triggerNow", (e) => e.routines.triggerNow(input.id, input.key)),
      "memory.propose": (input) =>
        run("memory.propose", (e) => e.proposeMemory(input.jobId, input.addition)),
      "skills.list": () =>
        read("skills.list", (e) =>
          skills(e.s).map(({ id, botId, title }) => ({ id, botId, title })),
        ),
      "skills.extractFromJob": (input) =>
        read("skills.extractFromJob", (e) => extract(e.s, input.jobId)),
      "skills.save": (input) => run("skills.save", (e) => saveSkill(e.s, input, e.clock())),
      "jobs.getTrackSnapshot": () => read("jobs.getTrackSnapshot", (e) => e.trackSnapshot()),
      "jobs.listEventsSince": (input) => read("jobs.listEventsSince", (e) => e.s.events(input)),
      "workbench.previews": () =>
        engine && permit("workbench.previews")
          ? Stream.callback<{ jobId: string; partial: string; attempt: number }>(
              (queue) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    const push = (jobId: string, partial: string) => {
                      const attempt = engine.s.get<{ n: number }>(
                        "SELECT attempt_count n FROM action_executions WHERE job_id=? AND status='executing' AND action_kind='provider.send'",
                        jobId,
                      )?.n;
                      if (attempt) Queue.offerUnsafe(queue, { jobId, partial, attempt });
                    };
                    engine.previews.add(push);
                    return push;
                  }),
                  (push) =>
                    Effect.sync(() => {
                      engine.previews.delete(push);
                    }),
                ),
              { bufferSize: 1, strategy: "sliding" },
            )
          : Stream.empty,
      "jobs.subscribeDelta": (input) =>
        engine && permit("jobs.subscribeDelta")
          ? Stream.callback<ReturnType<typeof engine.s.events>>(
              (queue) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    let cursor = input;
                    const changed = () => {
                      const batch = engine.s.events(cursor);
                      cursor = { daemon_epoch: batch.daemon_epoch, after_seq: batch.cursor_seq };
                      Queue.offerUnsafe(queue, batch);
                    };
                    changed();
                    engine.s.listeners.add(changed);
                    return changed;
                  }),
                  (changed) =>
                    Effect.sync(() => {
                      engine.s.listeners.delete(changed);
                    }),
                ),
              { bufferSize: 1, strategy: "sliding" },
            )
          : Stream.empty,
    }),
  );
}
