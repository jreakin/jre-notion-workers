/**
 * Persist dropped webhook keys in GateLogBuffer SQLite (BCH-11). Fail-open; 0 KV writes.
 */
import type { Env } from "./env.js";
import type { GateLogBuffer } from "./gate-log-do.js";
import { GATE_LOG_DO_RPC_TIMEOUT_MS } from "./gate-log-ring.js";
import { opaqueEventKey } from "./wake-gate/gate-orchestration.js";

/** Notion webhook payload `id` (delivery id), when present. */
export function notionWebhookEventId(parsed: Record<string, unknown>): string | null {
  const id = parsed.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

export function buildRecordDroppedInput(args: {
  parsed: Record<string, unknown>;
  rawBody: string;
  notionType: string | null;
  eventKey?: string;
  gate: string;
  reason: string;
}): RecordDroppedInput | null {
  const event_key = args.eventKey ?? opaqueEventKey(args.parsed, args.rawBody);
  if (!event_key || event_key === "unknown") {
    return null;
  }
  return {
    event_key,
    notion_event_id: notionWebhookEventId(args.parsed),
    event_type: args.notionType,
    gate: args.gate,
    reason: args.reason,
  };
}

export type RecordDroppedInput = {
  event_key: string;
  /** Notion webhook delivery id (`parsed.id`); nullable when id was absent (body-only keying). */
  notion_event_id: string | null;
  event_type: string | null;
  gate: string;
  reason: string;
};

/** Fail-open; never throws — safe to await on drop paths (response is already decided). */
export async function recordDroppedEvent(env: Env, input: RecordDroppedInput): Promise<void> {
  if (!env.GATE_LOG_DO || !input.event_key || input.event_key === "unknown") {
    return;
  }
  try {
    const ns = env.GATE_LOG_DO;
    const stub = ns.get(ns.idFromName("gate_log"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error("dropped_event_do_timeout")), GATE_LOG_DO_RPC_TIMEOUT_MS);
    });
    try {
      await Promise.race([stub.recordDropped(input), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    // fail-open: forwarding already dropped; replay ledger is best-effort
  }
}
