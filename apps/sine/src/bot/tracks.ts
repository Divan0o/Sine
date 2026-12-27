import { editableBot } from "./domain.ts";
import { invalid, need } from "./guards.ts";
import type { BotStore } from "./store.ts";

type Appearance = { waveform: string; track_order: number; color: string };
const defaults: Appearance = { waveform: "sine", track_order: 0, color: "#58D6AB" };
function patch(value: unknown): Partial<Appearance> {
  need(value && typeof value === "object" && !Array.isArray(value), invalid);
  const result: Partial<Appearance> = {};
  for (const [key, field] of Object.entries(value)) {
    switch (key) {
      case "waveform":
        need(
          typeof field === "string" && ["sine", "square", "sawtooth", "noise"].includes(field),
          invalid,
        );
        result.waveform = field;
        break;
      case "track_order":
        need(
          typeof field === "number" && Number.isSafeInteger(field) && field >= 0 && field <= 9999,
          invalid,
        );
        result.track_order = field;
        break;
      case "color":
        need(typeof field === "string" && /^#[0-9a-f]{6}$/iu.test(field), invalid);
        result.color = field;
        break;
      default:
        need(false, invalid);
    }
  }
  return result;
}
export function appearance(json: string): Appearance {
  return { ...defaults, ...patch(JSON.parse(json)) };
}
// Decode the entire wire object here. Struct decoding would strip unauthorized fields.
export function updateUiSynth(s: BotStore, input: unknown, clock: () => number) {
  need(
    input && typeof input === "object" && !Array.isArray(input) && Object.hasOwn(input, "botId"),
    invalid,
  );
  const { botId, ...fields } = input as Record<string, unknown>;
  need(typeof botId === "string" && Object.keys(fields).length > 0, invalid);
  const changes = patch(fields);
  return s.tx(() => {
    const existing = editableBot(s, botId);
    const next = { ...appearance(existing.ui_synth_json), ...changes };
    s.run("UPDATE bots SET ui_synth_json=? WHERE bot_id=?", JSON.stringify(next), botId);
    s.event("bot", botId, "appearance", clock());
    return botId;
  });
}
