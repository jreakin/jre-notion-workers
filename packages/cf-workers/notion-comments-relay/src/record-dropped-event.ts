/**
 * Persist dropped webhook keys in GateLogBuffer SQLite (BCH-11). Fail-open; 0 KV writes.
 */
import type { Env } from "./env.js";
import type { GateLogBuffer } from "./gate-log-do.js";
import { GATE_LOG_DO_RPC_TIMEOUT_MS } from "./gate-log-ring.js";

export type RecordDroppedInput = {
  event_key: string;
  gate: string;
  reason: string;
};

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
