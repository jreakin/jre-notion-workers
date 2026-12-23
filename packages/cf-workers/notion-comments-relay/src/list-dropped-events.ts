/**
 * Read dropped webhook ledger from GateLogBuffer SQLite (BCH-11). Read-only; setup route only.
 */
import type { DroppedEventListItem, ListDroppedEventsQuery } from "./dropped-events-store.js";
import type { Env } from "./env.js";
import { GATE_LOG_DO_RPC_TIMEOUT_MS } from "./gate-log-ring.js";

export type ListDroppedEventsResult =
  | { ok: true; dropped: DroppedEventListItem[] }
  | { ok: false; error: "gate_log_do_unavailable" | "gate_log_do_error" | "gate_log_do_timeout" };

export async function listDroppedEvents(
  env: Env,
  query: ListDroppedEventsQuery,
): Promise<ListDroppedEventsResult> {
  if (!env.GATE_LOG_DO) {
    return { ok: false, error: "gate_log_do_unavailable" };
  }
  try {
    const ns = env.GATE_LOG_DO;
    const stub = ns.get(ns.idFromName("gate_log"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error("list_dropped_do_timeout")), GATE_LOG_DO_RPC_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([stub.listDropped(query), timeout]);
      return { ok: true, dropped: result.dropped };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    if (err instanceof Error && err.message === "list_dropped_do_timeout") {
      return { ok: false, error: "gate_log_do_timeout" };
    }
    return { ok: false, error: "gate_log_do_error" };
  }
}
