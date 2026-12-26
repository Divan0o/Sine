type Receipt = { id: string; reply: string; outcome: "success" };
type Frame = {
  type?: unknown;
  session_id?: unknown;
  model?: unknown;
  role?: unknown;
  content?: unknown;
  delta?: unknown;
  status?: unknown;
  error?: unknown;
  tool_calls?: unknown;
  function_call?: unknown;
};

export function geminiFrames(
  model: string,
  delta?: (s: string) => void,
): { accept(line: string): boolean; receipt(): Receipt | undefined } {
  let state: -1 | 0 | 1 | 2 | 3 | 4 | 5 = typeof model === "string" && model.trim() ? 0 : -1;
  let id = "";
  let reply = "";
  const fail = (): false => {
    state = -1;
    id = "";
    reply = "";
    return false;
  };
  const emit = (text: string): boolean => {
    reply += text;
    try {
      delta?.(text);
    } catch {
      return fail();
    }
    return state >= 0;
  };
  return {
    accept(line: string): boolean {
      if (state < 0 || state === 5 || typeof line !== "string") return fail();
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        return fail();
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail();
      const o = raw as Frame;
      const allowed =
        o.type === "init"
          ? ["model"]
          : o.type === "message"
            ? ["role", "content", "delta"]
            : ["status", "stats"];
      if (Object.keys(o).some((k) => !["timestamp", "type", "session_id", ...allowed].includes(k)))
        return fail();
      if (
        Object.keys(o).some((k) => /tool|function|command|invocation/i.test(k)) ||
        (o.model !== undefined && o.model !== model) ||
        (o.type !== "init" && o.session_id !== undefined && o.session_id !== id)
      )
        return fail();
      if (o.error !== undefined || o.tool_calls !== undefined || o.function_call !== undefined)
        return fail();
      if (o.type === "init") {
        if (
          state !== 0 ||
          typeof o.session_id !== "string" ||
          !/^[a-zA-Z0-9_-]{1,100}$/u.test(o.session_id) ||
          o.model !== model
        )
          return fail();
        id = o.session_id;
        state = 1;
        return true;
      }
      if (o.type === "message") {
        if (o.role === "user") {
          if (state !== 1 || o.delta !== undefined || typeof o.content !== "string") return fail();
          state = 2;
          return true;
        }
        if (o.role !== "assistant" || typeof o.content !== "string" || !o.content) return fail();
        if (o.delta === true) {
          if (state !== 1 && state !== 2 && state !== 3) return fail();
          state = 3;
          return emit(o.content);
        }
        if (
          (o.delta !== undefined && o.delta !== false) ||
          (state !== 1 && state !== 2) ||
          !o.content.trim()
        )
          return fail();
        state = 4;
        return emit(o.content);
      }
      if (o.type === "result") {
        const stats = (
          raw as {
            stats?: {
              tool_calls?: number;
              toolCalls?: number;
              turns?: number;
              models?: Record<string, unknown>;
            };
          }
        ).stats;
        if (
          (stats !== undefined && (!stats || typeof stats !== "object" || Array.isArray(stats))) ||
          (stats?.models !== undefined &&
            (!stats.models ||
              typeof stats.models !== "object" ||
              Array.isArray(stats.models) ||
              Object.keys(stats.models).some((name) => name !== model))) ||
          stats?.tool_calls ||
          stats?.toolCalls ||
          (stats?.turns !== undefined && stats.turns !== 1)
        )
          return fail();
        if ((state !== 3 && state !== 4) || o.status !== "success" || !reply.trim()) return fail();
        if (o.session_id !== undefined && o.session_id !== id) return fail();
        state = 5;
        return true;
      }
      return fail();
    },
    receipt: () => (state === 5 ? { id, reply, outcome: "success" } : undefined),
  };
}
