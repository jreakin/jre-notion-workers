import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import type { Env } from "../src/env.js";
import { GateLogBuffer } from "../src/gate-log-do.js";

const SETUP = "setup-secret-test";
const ALLOWED = ["event_key", "notion_event_id", "event_type", "gate", "reason", "ts"] as const;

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

function makeEnvWithDo(): { env: Env; doInstance: GateLogBuffer } {
  const sql = sqlShim();
  let alarmAt: number | null = null;
  const ctx = {
    storage: {
      sql,
      getAlarm: async () => alarmAt,
      setAlarm: async (at: number) => void (alarmAt = at),
    },
  } as unknown as DurableObjectState;
  const env = {
    RELAY_KV: { get: async () => null, put: async () => {} } as unknown as KVNamespace,
    COS_WEBHOOK_URL: "u",
    COS_WEBHOOK_AUTHORIZATION: "a",
    SETUP_SECRET: SETUP,
    GATE_LOG_DAILY_WRITE_CAP: "60",
  } as Env;
  const doInstance = new GateLogBuffer(ctx, env);
  const ns = {
    idFromName: () => "gate_log",
    get: () => doInstance,
  };
  env.GATE_LOG_DO = ns as unknown as Env["GATE_LOG_DO"];
  return { env, doInstance };
}

async function getDropped(env: Env, secret?: string): Promise<Response> {
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const { default: worker } = await import("../src/index.js");
  const headers: Record<string, string> = {};
  if (secret !== undefined) headers["X-Setup-Secret"] = secret;
  return worker.fetch(new Request("https://relay/setup/dropped-events", { method: "GET", headers }), env, ctx);
}

describe("GET /setup/dropped-events", () => {
  test("401 without secret or with wrong secret", async () => {
    const { env } = makeEnvWithDo();
    expect((await getDropped(env)).status).toBe(401);
    expect((await getDropped(env, "wrong")).status).toBe(401);
  });

  test("503 when GATE_LOG_DO is unbound", async () => {
    const env = {
      RELAY_KV: { get: async () => null, put: async () => {} } as unknown as KVNamespace,
      SETUP_SECRET: SETUP,
    } as Env;
    const res = await getDropped(env, SETUP);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("gate_log_do_unavailable");
  });

  test("200 returns only allowed fields; demonstration lists notion_event_id after recordDropped", async () => {
    const { env, doInstance } = makeEnvWithDo();
    await doInstance.recordDropped({
      event_key: "ev:replay-demo",
      notion_event_id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      event_type: "page.deleted",
      gate: "page_lifecycle",
      reason: "page.deleted",
    });

    const res = await getDropped(env, SETUP);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: true;
      dropped: Record<string, unknown>[];
    };
    expect(body.ok).toBe(true);
    expect(body.dropped.length).toBeGreaterThanOrEqual(1);
    const row = body.dropped.find((r) => r.notion_event_id === "f47ac10b-58cc-4372-a567-0e02b2c3d479");
    expect(row).toBeDefined();
    expect(Object.keys(row!).sort()).toEqual([...ALLOWED].sort());
    expect(row!.notion_event_id).toBe("f47ac10b-58cc-4372-a567-0e02b2c3d479");

    // Paste-friendly demonstration output (no secrets)
    const demoJson = JSON.stringify({ ok: body.ok, dropped: body.dropped }, null, 2);
    console.log("SETUP_DROPPED_EVENTS_DEMO_JSON:", demoJson);
    expect(demoJson).toContain("f47ac10b-58cc-4372-a567-0e02b2c3d479");
  });
});
