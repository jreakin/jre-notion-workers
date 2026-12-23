import { describe, expect, test } from "bun:test";
import type { Env } from "../src/env.js";
import {
  buildRecordDroppedInput,
  notionWebhookEventId,
  recordDroppedEvent,
} from "../src/record-dropped-event.js";
import { opaqueEventKey } from "../src/wake-gate/gate-orchestration.js";

describe("recordDroppedEvent", () => {
  test("buildRecordDroppedInput includes Notion delivery id and event_type for replay", () => {
    const parsed = { id: "8f3c2e1a-0000-4000-8000-aaaaaaaaaaaa", type: "comment.created" };
    const input = buildRecordDroppedInput({
      parsed,
      rawBody: "{}",
      notionType: "comment.created",
      gate: "echo_filter",
      reason: "own_echo",
    });
    expect(input).not.toBeNull();
    expect(input!.notion_event_id).toBe("8f3c2e1a-0000-4000-8000-aaaaaaaaaaaa");
    expect(input!.event_type).toBe("comment.created");
    expect(input!.event_key).toBe(opaqueEventKey(parsed, "{}"));
  });

  test("notion_event_id is null when webhook id is missing", () => {
    expect(notionWebhookEventId({})).toBeNull();
    const input = buildRecordDroppedInput({
      parsed: {},
      rawBody: '{"x":1}',
      notionType: "page.content_updated",
      gate: "cos_prefilter",
      reason: "ack_only",
    });
    expect(input?.notion_event_id).toBeNull();
    expect(input?.event_type).toBe("page.content_updated");
  });

  test("never throws when DO RPC rejects (fail-open)", async () => {
    const env = {
      GATE_LOG_DO: {
        idFromName: () => "id",
        get: () => ({
          recordDropped: () => Promise.reject(new Error("do_unavailable")),
        }),
      },
    } as unknown as Env;
    await expect(
      recordDroppedEvent(env, {
        event_key: "ev:abc",
        notion_event_id: "evt-1",
        event_type: "comment.created",
        gate: "echo_filter",
        reason: "own_echo",
      }),
    ).resolves.toBeUndefined();
  });
});
