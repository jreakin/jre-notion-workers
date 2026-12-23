/**
 * 7-day retention of dropped webhooks in GateLogBuffer SQLite (0 KV writes per drop).
 * Stores opaque event_key (join/dedup), Notion delivery id + event_type for replay lookup.
 * No bodies, titles, names, or emails.
 */
export const DROPPED_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type DroppedEventRow = {
  event_key: string;
  notion_event_id: string | null;
  event_type: string | null;
  ts: string;
  gate: string;
  reason: string;
};

function migrateDroppedEventsSchema(sql: SqlStorage): void {
  try {
    sql.exec("ALTER TABLE dropped_events ADD COLUMN notion_event_id TEXT");
  } catch {
    // column exists
  }
  try {
    sql.exec("ALTER TABLE dropped_events ADD COLUMN event_type TEXT");
  } catch {
    // column exists
  }
}

export class SqlDroppedEventsStore {
  constructor(private sql: SqlStorage) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS dropped_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event_key TEXT NOT NULL, gate TEXT NOT NULL, reason TEXT NOT NULL, notion_event_id TEXT, event_type TEXT)",
    );
    migrateDroppedEventsSchema(sql);
    sql.exec("CREATE INDEX IF NOT EXISTS dropped_events_at ON dropped_events (at)");
  }

  record(row: DroppedEventRow, at: number, ttlMs: number = DROPPED_EVENT_TTL_MS): void {
    const cutoff = at - ttlMs;
    this.sql.exec("DELETE FROM dropped_events WHERE at < ?", cutoff);
    this.sql.exec(
      "INSERT INTO dropped_events (at, event_key, gate, reason, notion_event_id, event_type) VALUES (?, ?, ?, ?, ?, ?)",
      at,
      row.event_key,
      row.gate,
      row.reason,
      row.notion_event_id,
      row.event_type,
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

  listForTests(
    limit = 50,
  ): {
    at: number;
    event_key: string;
    notion_event_id: string | null;
    event_type: string | null;
    gate: string;
    reason: string;
  }[] {
    return this.sql
      .exec<{
        at: number;
        event_key: string;
        notion_event_id: string | null;
        event_type: string | null;
        gate: string;
        reason: string;
      }>(
        "SELECT at, event_key, notion_event_id, event_type, gate, reason FROM dropped_events ORDER BY id DESC LIMIT ?",
        limit,
      )
      .toArray()
      .map((r) => ({
        at: Number(r.at),
        event_key: String(r.event_key),
        notion_event_id: r.notion_event_id == null ? null : String(r.notion_event_id),
        event_type: r.event_type == null ? null : String(r.event_type),
        gate: String(r.gate),
        reason: String(r.reason),
      }));
  }
}
