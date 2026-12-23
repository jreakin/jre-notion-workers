/**
 * 7-day retention of dropped webhook event keys in GateLogBuffer SQLite (0 KV writes per drop).
 * No bodies, titles, or raw Notion ids — only opaque event_key + gate + reason + timestamp.
 */
export const DROPPED_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type DroppedEventRow = {
  event_key: string;
  ts: string;
  gate: string;
  reason: string;
};

export class SqlDroppedEventsStore {
  constructor(private sql: SqlStorage) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS dropped_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event_key TEXT NOT NULL, gate TEXT NOT NULL, reason TEXT NOT NULL)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS dropped_events_at ON dropped_events (at)");
  }

  record(row: DroppedEventRow, at: number, ttlMs: number = DROPPED_EVENT_TTL_MS): void {
    const cutoff = at - ttlMs;
    this.sql.exec("DELETE FROM dropped_events WHERE at < ?", cutoff);
    this.sql.exec(
      "INSERT INTO dropped_events (at, event_key, gate, reason) VALUES (?, ?, ?, ?)",
      at,
      row.event_key,
      row.gate,
      row.reason,
    );
  }

  count(): number {
    return Number(this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM dropped_events").one().n);
  }

  oldestAt(): number | null {
    const r = this.sql
      .exec<{ at: number }>("SELECT at FROM dropped_events ORDER BY at ASC LIMIT 1")
      .toArray()[0];
    return r ? Number(r.at) : null;
  }

  listForTests(limit = 50): { at: number; event_key: string; gate: string; reason: string }[] {
    return this.sql
      .exec<{ at: number; event_key: string; gate: string; reason: string }>(
        "SELECT at, event_key, gate, reason FROM dropped_events ORDER BY id DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((r) => ({
        at: Number(r.at),
        event_key: String(r.event_key),
        gate: String(r.gate),
        reason: String(r.reason),
      }));
  }
}
