import { describe, expect, test } from "bun:test";
import { MUST_WAKE_OVERRIDE_NAMES, mustWakeOverrideReason } from "../src/wake-gate/clef-overrides.js";
import {
  CONTENT_UPDATED_GATE_NAME,
  decideContentUpdatedShadowGate,
  isContentUpdatedCandidate,
  isKnownContentUpdatedEvent,
} from "../src/wake-gate/content-updated-shadow-gate.js";
import { ingressGateContractFields } from "../src/wake-gate/gate-contract-fields.js";
import type { GateEventContext } from "../src/wake-gate/gate-event-types.js";
import { FLEET_ARTIFACTS_DATA_SOURCE_ID } from "../src/wake-gate/echo-filter-config.js";

const env = {
  TRACKED_DATA_SOURCE_IDS: FLEET_ARTIFACTS_DATA_SOURCE_ID,
} as import("../src/env.js").Env;

function ctx(over: Partial<GateEventContext> & { notionType?: string | null }): GateEventContext {
  return {
    notionType: over.notionType ?? "page.content_updated",
    rawBody: "{}",
    isCommentEvent: false,
    propertiesAvailable: false,
    properties: over.properties ?? {},
    johnUserIds: new Set(["john-uuid"]),
    fleetCommentsBotIds: new Set(),
    submittedPropertyIds: new Set(),
    needsJohnPropertyIds: new Set(),
    nonSubmittedPropertyIds: new Set(),
    updatedPropertyIds: [],
    webhookAuthorIds: [],
    duplicateWithin60s: false,
    ...over,
  } as GateEventContext;
}

describe("content_updated shadow gate (BCH-11)", () => {
  test("candidate and known event types", () => {
    expect(isContentUpdatedCandidate("page.content_updated")).toBe(true);
    expect(isKnownContentUpdatedEvent("page.content_updated")).toBe(true);
    expect(isKnownContentUpdatedEvent("block.content_updated")).toBe(false);
  });

  test("unknown *.content_updated fails open to would_wake", () => {
    const d = decideContentUpdatedShadowGate(
      ctx({ notionType: "block.content_updated" }),
      { data: { parent: { type: "database_id", database_id: "x" } } },
      env,
    );
    expect(d.decision).toBe("would_wake");
    expect(d.reason).toBe("unknown_event_type");
    expect(d.gate_name).toBe(CONTENT_UPDATED_GATE_NAME);
  });

  test("never drops: shadow verdict only (would_skip on untracked parent)", () => {
    const d = decideContentUpdatedShadowGate(
      ctx({
        webhookParentDataSourceId: "00000000-0000-0000-0000-000000000099",
      }),
      { data: { parent: { type: "database_id", data_source_id: "00000000-0000-0000-0000-000000000099" } } },
      env,
    );
    expect(d.decision).toBe("would_skip");
    expect(d.reason).toBe("untracked_parent");
  });

  test("MUST_WAKE override wins over would_skip parent", () => {
    const parsed = {
      data: {
        parent: { type: "database_id", data_source_id: "00000000-0000-0000-0000-000000000099" },
        rich_text: [{ type: "mention", mention: { type: "user", user: { id: "john-uuid" } } }],
      },
    };
    const gctx = ctx({
      webhookParentDataSourceId: "00000000-0000-0000-0000-000000000099",
      authorId: "john-uuid",
      webhookAuthorIds: ["john-uuid"],
    });
    expect(mustWakeOverrideReason(gctx, parsed)).toBe("john_mention");
    const d = decideContentUpdatedShadowGate(gctx, parsed, env);
    expect(d.decision).toBe("would_wake");
    expect(String(d.inputs.override)).toBe("john_mention");
    for (const n of MUST_WAKE_OVERRIDE_NAMES) {
      expect(typeof n).toBe("string");
    }
  });

  test("additive contract fields", () => {
    const fields = ingressGateContractFields(ctx({ notionType: "page.content_updated" }));
    expect(fields.routine).toBe("chief-of-staff");
    expect(fields.source).toBe("notion_webhook");
    expect(fields.event_type).toBe("page.content_updated");
  });
});
