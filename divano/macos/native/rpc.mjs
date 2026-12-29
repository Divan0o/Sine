// The signed desktop's only T3 transport. Credentials stay in this process.
import { ORCHESTRATION_PROTOCOL_VERSION, WsRpcGroup, SineBotRpcGroup } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
export { quotaSummary } from "../../../packages/client-runtime/src/divano/quota.ts";

export async function connect(link, port, lost) {
  const url = new URL(link);
  if (
    url.origin !== "http://127.0.0.1:" + port ||
    url.pathname !== "/pair" ||
    !url.hash.startsWith("#token=") ||
    url.username ||
    url.password
  ) {
    throw new Error("配对来源不正确。");
  }
  const call = async (path, headers, payload) => {
    const result = await fetch(url.origin + path, {
      method: "POST",
      headers: { origin: url.origin, ...headers },
      redirect: "error",
      ...(payload ? { body: JSON.stringify(payload) } : {}),
      signal: AbortSignal.timeout(12_000),
    });
    if (!result.ok) throw new Error("本机配对失败 " + result.status);
    return result;
  };
  const session = await call(
    "/api/auth/browser-session",
    { "content-type": "application/json" },
    { credential: new URLSearchParams(url.hash.slice(1)).get("token") },
  );
  const cookie = session.headers
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .filter((s) => s && !s.endsWith("="))
    .join("; ");
  await session.body?.cancel();
  if (!cookie) throw new Error("未能建立本机连接。");
  const ticket = await (await call("/api/auth/websocket-ticket", { cookie })).json();
  if (!ticket.ticket) throw new Error("配对已失效。");
  const address =
    "ws://127.0.0.1:" +
    port +
    "/ws?orchestrationProtocol=" +
    ORCHESTRATION_PROTOCOL_VERSION +
    "&wsTicket=" +
    encodeURIComponent(ticket.ticket);
  const scope = await Effect.runPromise(Scope.make());
  const run = (task, options) =>
    Effect.runPromise(Effect.provideService(task, Scope.Scope, scope), options);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    return Effect.runPromise(Scope.close(scope, Exit.void));
  };
  const transport = Layer.succeed(Socket.WebSocketConstructor)(() => {
    const socket = new WebSocket(address);
    socket.addEventListener(
      "close",
      () => {
        if (closed) return;
        void close();
        lost();
      },
      { once: true },
    );
    return socket;
  });
  try {
    const context = await run(
      Layer.build(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(Socket.layerWebSocket(address)),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(transport),
        ),
      ),
    );
    const rpc = await run(
      RpcClient.make(WsRpcGroup.merge(SineBotRpcGroup)).pipe(Effect.provideContext(context)),
    );
    const request = (method, data = {}, { signal } = {}) => {
      if (closed) throw new Error("本机连接已结束。");
      return run(
        rpc[method](data).pipe(
          Effect.timeout(
            method === "orchestration.getThreadProjection" ? "4 seconds" : "40 seconds",
          ),
        ),
        signal ? { signal } : undefined,
      );
    };
    const subscribe = (method, input, next, fail) => {
      const controller = new AbortController();
      const stream = Stream.runForEach(rpc[method](input), (v) => Effect.sync(() => next(v)));
      Effect.runPromise(Effect.provideService(stream, Scope.Scope, scope), {
        signal: controller.signal,
      }).then(
        () => {
          if (!closed && !controller.signal.aborted) fail();
        },
        () => {
          if (!closed && !controller.signal.aborted) fail();
        },
      );
      return () => controller.abort();
    };
    return { close, request, subscribe, supportsBots: true, supportsPreviews: true };
  } catch (e) {
    await close();
    throw e;
  }
}
