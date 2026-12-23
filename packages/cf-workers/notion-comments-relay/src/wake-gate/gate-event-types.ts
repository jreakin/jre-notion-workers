export type WakeDecisionOutcome = "would_wake" | "would_skip" | "would_log_only";

export type ClefDecisionOutcome = "would_wake" | "would_skip" | "would_batch" | "would_log_only";

export type WakeGateDecision = {
  gate_name: string;
  decision: WakeDecisionOutcome;
  reason: string;
  inputs: Record<string, unknown>;
  ts: string;
  mode: "shadow";
};

export type NotionPageProperties = {
  title?: string;
  needsJohn?: boolean;
  sensitive?: boolean;
  kind?: string;
  sourceRepo?: string;
  documentType?: string;
  authorLane?: string;
  inTrash?: boolean;
  submittedChanged?: boolean;
  adDocsParseOk?: boolean;
  /** Masked Clef auxiliary fields from page properties (select/status/multi_select, lane-like). */
  clefMasked?: Record<string, string>;
  launchScopeLabel?: string;
  scopeLabel?: string;
  statusLabel?: string;
  usedTitlePropertyName?: string;
  needsReview?: boolean;
};

export type ClefShadowLogEntry = {
  ts: string;
  gate: "clef_wake";
  item_id: string;
  source: string;
  event: string | null;
  rule_decision: WakeDecisionOutcome;
  clef_decision: ClefDecisionOutcome;
  p_action: number | null;
  p_dup: number | null;
  q_when: string | null;
  confidence: number | null;
  model: string | null;
  latency_ms: number | null;
  sampled_full: {
    decision: ClefDecisionOutcome;
    p_action: number;
    p_dup: number;
    q_when: string;
    model: string;
  } | null;
  mode: string;
  actually_ran: string;
  reason: string;
  /** Set only on rule-skip shadow rows (rule said skip; Clef scored it shadow-only). */
  decision?: "rule_skip";
  /** True when rules skipped but Clef said would_wake (false-skip candidate). */
  candidate_false_skip?: boolean;
  /** Pre-Clef same-item dedupe: this event repeated an item+event type already seen in the window. */
  dedupe_repeat?: boolean;
  /** 1-based count of this item+event type inside the dedupe window (set on repeats). */
  item_event_count?: number;
  /** Opaque per-webhook-event key; joins clef_wake_shadow rows with cos_prefilter rows. */
  event_key?: string;
  /** BCH-11: ingress routine slug. */
  routine?: string;
  /** BCH-11: duplicate of `event` for gate contract grading. */
  event_type?: string | null;
  /** Rule said wake, dedupe would drop it: one saved wake. Sum per unique item_id for grading. */
  saved_wake?: boolean;
  /** rule_skip rows: true when Clef actually scored this skip (false = cap / error / mode off / excluded). */
  scored?: boolean;
  /** rule_skip rows: excluded by policy (jre@mail.grokbot.com); never scored, never counted as unscored. */
  excluded?: boolean;
  /** rule_skip rows for dedupe repeats: unscored because the dedupe-repeat daily cap was exhausted. */
  cap_exhausted?: boolean;
  /** Echo-filter skip rows (LOCK-69): the drop reason (own_echo / agent_prefix / untracked_property_edit). */
  echo_reason?: string;
  /** Wake-path page.created row that met the Option 1 skip rule (p_action <= 0.05, q_when ignore). */
  page_created_rule?: "would_skip";
  /** Row written by the forward path when CLEF_SKIP_PAGE_CREATED_LIVE=1 actually skipped the event. */
  live_skip?: boolean;
  /** Opaque hash of the Clef state string (never the string itself). */
  state_hash?: string;
};

export type FleetLocksFieldSnapshot = {
  statusName?: string;
  adoptedAt?: string;
  adoptedBySet: boolean;
  adoptedByPersonIds: string[];
  grandfathered: boolean;
  parseOk: boolean;
};

export type GateEventContext = {
  notionType: string | null;
  rawBody: string;
  /** Opaque hash of the webhook event (event id, else raw body). Same for the forward path and shadow gates. */
  eventKey?: string;
  /**
   * Per-request page-fetch memo scope (random, one per webhook request). The prefilter and the shadow
   * gates of the same request share one Notion GET per page; a later delivery never reuses it.
   */
  fetchScope?: string;
  pageId?: string;
  authorId?: string;
  webhookAuthorIds?: string[];
  authorName?: string;
  pageAuthorId?: string;
  pageCreatedById?: string;
  pageLastEditedById?: string;
  isCommentEvent: boolean;
  properties?: NotionPageProperties;
  propertiesAvailable: boolean;
  parentDatabaseTitle?: string;
  /**
   * Config name of the parent when it is a configured / tracked source ("Fleet: Locks", "AD Docs",
   * "Fleet: Artifacts", "tracked"); see tracked-parent-names.ts. Undefined for unconfigured parents.
   */
  parentDbConfigName?: string;
  webhookParentDataSourceId?: string;
  webhookParentDatabaseId?: string;
  needsJohnNow?: boolean;
  duplicateWithin60s?: boolean;
  priorWakeHash?: string;
  johnUserIds: Set<string>;
  fleetCommentsBotIds: Set<string>;
  submittedPropertyIds: Set<string>;
  /** Optional (NEEDS_JOHN_PROPERTY_IDS). Empty ⇒ the properties_updated change rule is inert. */
  needsJohnPropertyIds?: Set<string>;
  /** comment.* events: the comment's own id (entity.id); the pre-Clef dedupe key for comments. */
  commentId?: string;
  nonSubmittedPropertyIds: Set<string>;
  updatedPropertyIds: string[];
  fleetLocksDataSourceId?: string;
  fleetLocksDatabaseId?: string;
  fleetLocksParentKnown?: boolean;
  webhookIndicatedFleetLocks?: boolean;
  fleetLocksFields?: FleetLocksFieldSnapshot;
  fleetLocksAdoptedAt?: string;
  notionFetchFailReason?: string;
  adoptedAtAlreadyWoken?: string;
};
