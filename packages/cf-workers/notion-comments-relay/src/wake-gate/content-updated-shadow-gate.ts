/**
 * BCH-11 shadow-only gate for page.content_updated (and similar subscription types).
 * Logs would_wake / would_skip; never drops or alters forwarding.
 */
import type { Env } from "../env.js";
import { adoptedChangeGateName } from "./adopted-change-gate.js";
import { mustWakeOverrideReason } from "./clef-overrides.js";
import { FLEET_LOCKS_STATUS_ADOPTED } from "./fleet-locks-properties.js";
import { isJohn, isTruthyFlag } from "./gate-context-safety.js";
import type { GateEventContext, WakeGateDecision } from "./gate-event-types.js";
import { echoFilterConfigFromEnv } from "./echo-filter-config.js";
import { trackedParentName, trackedParentNameMap } from "./tracked-parent-names.js";

export const CONTENT_UPDATED_GATE_NAME = "ingress_content_updated";
export const CONTENT_UPDATED_RULE_VERSION = "bch11-2026-12-23";

function wake(
  reason: string,
  ctx: GateEventContext,
  extra: Record<string, unknown> = {},
): WakeGateDecision {
  return {
    gate_name: CONTENT_UPDATED_GATE_NAME,
    decision: "would_wake",
    reason,
    inputs: { notion_type: ctx.notionType, ...extra },
    ts: new Date().toISOString(),
    mode: "shadow",
  };
}

function skip(
  reason: string,
  ctx: GateEventContext,
  extra: Record<string, unknown> = {},
): WakeGateDecision {
  return {
    gate_name: CONTENT_UPDATED_GATE_NAME,
    decision: "would_skip",
    reason,
    inputs: { notion_type: ctx.notionType, ...extra },
    ts: new Date().toISOString(),
    mode: "shadow",
  };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
}

export function isContentUpdatedCandidate(notionType: string | null): boolean {
  if (!notionType) return false;
  return notionType.endsWith(".content_updated");
}

export function isKnownContentUpdatedEvent(notionType: string | null): boolean {
  return notionType === "page.content_updated";
}

function parentIsPage(parsed: Record<string, unknown>): boolean {
  const parent = asRecord(asRecord(parsed.data)?.parent);
  if (!parent) return false;
  const t = typeof parent.type === "string" ? parent.type : "";
  return t === "page" || t === "page_id" || typeof parent.page_id === "string";
}

function resolveTrackedParent(ctx: GateEventContext, env: Env): string | undefined {
  if (ctx.parentDbConfigName) return ctx.parentDbConfigName;
  const names = trackedParentNameMap(env);
  return trackedParentName(
    [ctx.webhookParentDataSourceId, ctx.webhookParentDatabaseId],
    names,
  );
}

export function decideContentUpdatedShadowGate(
  ctx: GateEventContext,
  parsed: Record<string, unknown>,
  env: Env,
  ruleDecisions: WakeGateDecision[] = [],
): WakeGateDecision {
  const notionType = ctx.notionType;
  if (!isContentUpdatedCandidate(notionType)) {
    return wake("not_content_updated", ctx);
  }
  if (!isKnownContentUpdatedEvent(notionType)) {
    return wake("unknown_event_type", ctx, { is_error: true, error_class: "unknown_event_type" });
  }

  const adopted = ruleDecisions.find((d) => d.gate_name === adoptedChangeGateName);
  if (adopted?.decision === "would_wake" && adopted.reason === "adopted_change") {
    return wake("adopted_change", ctx, { override: "adopted_change" });
  }

  const override = mustWakeOverrideReason(ctx, parsed);
  if (override) {
    return wake(`override:${override}`, ctx, { override });
  }
  if (isJohn(ctx)) {
    return wake("john_authored", ctx, { override: "john_authored" });
  }
  if (ctx.fleetLocksFields?.statusName === FLEET_LOCKS_STATUS_ADOPTED) {
    return wake("adopted_status", ctx, { override: "adopted_status" });
  }

  if (isTruthyFlag(ctx.properties?.inTrash)) {
    return skip("in_trash", ctx);
  }

  if (parentIsPage(parsed)) {
    return skip("page_parent", ctx);
  }

  const tracked = resolveTrackedParent(ctx, env);
  const cfg = echoFilterConfigFromEnv(env);
  const parentIds = [ctx.webhookParentDataSourceId, ctx.webhookParentDatabaseId].filter(
    Boolean,
  ) as string[];
  const anyTracked =
    tracked !== undefined || parentIds.some((id) => cfg.trackedParentIds.has(id));

  if (
    !anyTracked &&
    parentIds.length === 0 &&
    !ctx.webhookParentDataSourceId &&
    !ctx.webhookParentDatabaseId
  ) {
    return wake("parent_unknown", ctx);
  }
  if (!anyTracked) {
    return skip("untracked_parent", ctx);
  }
  return wake("tracked_parent_content", ctx, { parent_config: tracked ?? "tracked" });
}
