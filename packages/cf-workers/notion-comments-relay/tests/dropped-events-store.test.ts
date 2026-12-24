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
    store.record(
      {
        event_key: "ev:old",
        notion_event_id: "old-id",
        event_type: "comment.created",
        ts: new Date(now - DROPPED_EVENT_TTL_MS - 1).toISOString(),
        gate: "echo_filter",
        reason: "own_echo",
      },
      now - DROPPED_EVENT_TTL_MS - 5_000,
    );
    store.record(
      {
        event_key: "ev:new",
        notion_event_id: "new-id",
        event_type: "comment.created",
        ts: new Date(now).toISOString(),
        gate: "echo_filter",
        reason: "own_echo",
      },
      now,
    );
    expect(store.count()).toBe(1);
    expect(store.listForTests()[0]?.event_key).toBe("ev:new");
  });

  test("stores replay ids without bodies or PII fields", () => {
    const store = new SqlDroppedEventsStore(sqlShim());
    const at = Date.now();
    store.record(
      {
        event_key: "ev:abc123",
        notion_event_id: "8f3c2e1a-0000-4000-8000-aaaaaaaaaaaa",
        event_type: "page.content_updated",
        ts: new Date(at).toISOString(),
        gate: "cos_prefilter",
        reason: "ack_only",
      },
      at,
    );
    const row = store.listForTests()[0]!;
    expect(row.event_key).toBe("ev:abc123");
    expect(row.notion_event_id).toBe("8f3c2e1a-0000-4000-8000-aaaaaaaaaaaa");
    expect(row.event_type).toBe("page.content_updated");
    expect(row.gate).toBe("cos_prefilter");
    expect(row.reason).toBe("ack_only");
    expect(Object.keys(row)).not.toContain("body");
  });

  test("migrates legacy table without notion_event_id columns", () => {
    const db = new Database(":memory:");
    db.run(
      "CREATE TABLE dropped_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event_key TEXT NOT NULL, gate TEXT NOT NULL, reason TEXT NOT NULL)",
    );
    const sql = {
      exec(q: string, ...b: unknown[]) {
        const st = db.query(q);
        const rows = /^\s*select/i.test(q) ? (st.all(...(b as never[])) as Record<string, unknown>[]) : (st.run(...(b as never[])), []);
        return { toArray: () => rows, one: () => rows[0]! };
      },
    } as unknown as SqlStorage;
    const store = new SqlDroppedEventsStore(sql);
    store.record(
      {
        event_key: "ev:migrated",
        notion_event_id: "evt-mig",
        event_type: "comment.updated",
        ts: new Date().toISOString(),
        gate: "echo_filter",
        reason: "x",
      },
      Date.now(),
    );
    expect(store.listForTests()[0]?.notion_event_id).toBe("evt-mig");
  });

  test("list returns six fields newest-first with gate and since filters", () => {
    const store = new SqlDroppedEventsStore(sqlShim());
    const t1 = 1_700_000_000_000;
    const t2 = t1 + 60_000;
    store.record(
      {
        event_key: "ev:1",
        notion_event_id: "id-1",
        event_type: "comment.created",
        ts: new Date(t1).toISOString(),
        gate: "echo_filter",
        reason: "a",
      },
      t1,
    );
    store.record(
      {
        event_key: "ev:2",
        notion_event_id: "id-2",
        event_type: "page.deleted",
        ts: new Date(t2).toISOString(),
        gate: "page_lifecycle",
        reason: "page.deleted",
      },
      t2,
    );
    const all = store.list();
    expect(all.map((r) => r.notion_event_id)).toEqual(["id-2", "id-1"]);
    expect(Object.keys(all[0]!).sort()).toEqual(
      ["event_key", "event_type", "gate", "notion_event_id", "reason", "ts"].sort(),
    );
    expect(store.list({ gate: "echo_filter" })).toHaveLength(1);
    expect(store.list({ since: t2 })).toHaveLength(1);
    expect(store.list({ limit: 1 })).toHaveLength(1);
    expect(store.count()).toBe(2);
  });
});
