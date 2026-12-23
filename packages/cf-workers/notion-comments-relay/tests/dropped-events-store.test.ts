import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { DROPPED_EVENT_TTL_MS, SqlDroppedEventsStore } from "../src/dropped-events-store.js";

function sqlShim(): SqlStorage {
  const db = new Database(":memory:");
  return {
    exec(q: string, ...b: unknown[]) {
      const st = db.query(q);
      const rows = /^\s*select/i.test(q) ? (st.all(...(b as never[])) as Record<string, unknown>[]) : (st.run(...(b as never[])), []);
      return { toArray: () => rows, one: () => rows[0]! };
    },
  } as unknown as SqlStorage;
}

describe("dropped_events SQLite store (7-day retention)", () => {
  test("prunes rows older than TTL on insert", () => {
    const store = new SqlDroppedEventsStore(sqlShim());
    const now = 1_700_000_000_000;
    store.record({ event_key: "ev:old", ts: new Date(now - DROPPED_EVENT_TTL_MS - 1).toISOString(), gate: "echo_filter", reason: "own_echo" }, now - DROPPED_EVENT_TTL_MS - 5_000);
    store.record({ event_key: "ev:new", ts: new Date(now).toISOString(), gate: "echo_filter", reason: "own_echo" }, now);
    expect(store.count()).toBe(1);
    expect(store.listForTests()[0]?.event_key).toBe("ev:new");
  });

  test("stores only opaque event_key and codes", () => {
    const store = new SqlDroppedEventsStore(sqlShim());
    const at = Date.now();
    store.record({ event_key: "ev:abc123", ts: new Date(at).toISOString(), gate: "cos_prefilter", reason: "ack_only" }, at);
    const row = store.listForTests()[0]!;
    expect(row.event_key).toBe("ev:abc123");
    expect(row.gate).toBe("cos_prefilter");
    expect(row.reason).toBe("ack_only");
    expect(Object.keys(row)).not.toContain("body");
  });
});
