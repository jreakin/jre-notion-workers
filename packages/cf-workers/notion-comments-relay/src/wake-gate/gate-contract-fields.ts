/**
 * BCH-11 additive gate-log contract fields (shadow only). Does not rename existing keys.
 */
import type { GateEventContext } from "./gate-event-types.js";

/** Chief of Staff ingress routine slug (webhook relay target). */
export const INGRESS_ROUTINE_SLUG = "chief-of-staff";

export const INGRESS_SOURCE = "notion_webhook" as const;

export type IngressGateContractFields = {
  routine: typeof INGRESS_ROUTINE_SLUG;
  source: typeof INGRESS_SOURCE;
  event_type: string | null;
};

export function ingressGateContractFields(
  ctx: Pick<GateEventContext, "notionType">,
): IngressGateContractFields {
  return {
    routine: INGRESS_ROUTINE_SLUG,
    source: INGRESS_SOURCE,
    event_type: ctx.notionType,
  };
}
