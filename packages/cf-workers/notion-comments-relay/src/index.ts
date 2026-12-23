/**
 * Notion Integration webhooks → Grok Bot CoS comments ingress relay.
 * - Drops page.deleted / page.undeleted (subscription off; defense in depth).
 * - Coalesces other signed events for ~20s into one Cos wake.
 * - Cron safety flush (~1m) calls flushCoalesce when waitUntil may have been dropped.
 */

import type { Env } from "./env.js";
import { buildGateContext } from "./wake-gate/gate-orchestration.js";
import { buildRecordDroppedInput, recordDroppedEvent } from "./record-dropped-event.js";
import {
  GATE_LOG_DROP_REASON,
  gateLogBlocksForward,
} from "./wake-gate/gate-log-filter.js";
import { runShadowWakeGates } from "./wake-gate/wake-gate-shadow.js";
import { awaitClefVerdict, isLiveSkipVerdict, logClefLiveSkip, readClefLiveDecisionTimeoutMs } from "./wake-gate/clef-live-skip.js";
import { kvExplicitlyBlocksClefLiveSkip, wantsClefLiveVerdictAwait } from "./wake-gate/clef-live-skip-policy.js";
import type { ClefGateResult } from "./wake-gate/clef-wake-gate.js";
import { cosPrefilterLive, decideCosPrefilterAfterFetch, logCosPrefilter } from "./wake-gate/cos-prefilter.js";
import { decideEchoFilter, logEchoFilter, resolveEchoCommentText } from "./wake-gate/echo-filter.js";
import { runEchoSkipClefShadow } from "./wake-gate/clef-echo-skip-shadow.js";
import { echoFilterConfigFromEnv } from "./wake-gate/echo-filter-config.js";
import { kvTtl } from "./kv-ttl.js";
import { COALESCE_MAX_ATTEMPTS, coalesceBackingOff, coalesceRetryDelayMs } from "./coalesce-backoff.js";
import { flushGateLogRing } from "./gate-log-ring.js";
import { DROPPED_EVENTS_LIST_MAX_LIMIT } from "./dropped-events-store.js";
import { listDroppedEvents } from "./list-dropped-events.js";
import { withMeteredKv } from "./kv-write-meter.js";
import { claimDebugCaptureSlot } from "./debug-capture-throttle.js";

export { GateLogBuffer } from "./gate-log-do.js";
import { PLAN_APPROVED_PATH, bearerHeader, handlePlanApprovedAutomation } from "./plan-approved-automation.js";

export type { Env } from "./env.js";

const TOKEN_KEY = "notion_verification_token";
const LAST_POST_KEY = "last_notion_post";
const LAST_FORWARD_KEY = "last_forward";
const COALESCE_BUF_KEY = "coalesce_buffer";
const COALESCE_LOCK_KEY = "coalesce_flush_scheduled";
const COALESCE_FLUSHING_KEY = "coalesce_flushing";
const COALESCE_MS = 20_000;
const COALESCE_MAX = 40;
const FORWARD_HISTORY_KEY = "forward_history";
const FORWARD_HISTORY_MAX = 10;

type CoalesceItem = {
  at: string;
  notion_type: string | null;
  body: string;
  signature: string | null;
  /** Failed forward attempts so far (absent = never tried). */
  attempts?: number;
  /** Epoch ms before which the cron / scheduled flush must not retry this buffer. */
  next_at?: number;
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function parseDroppedEventsListQuery(url: URL): {
  limit?: number;
  gate?: string;
  since?: number;
} {
  const out: { limit?: number; gate?: string; since?: number } = {};
  const limitRaw = url.searchParams.get("limit");
  if (limitRaw != null && limitRaw !== "") {
    const n = Number.parseInt(limitRaw, 10);
    if (Number.isFinite(n)) {
      out.limit = Math.min(DROPPED_EVENTS_LIST_MAX_LIMIT, Math.max(1, n));
    }
  }
  const gate = url.searchParams.get("gate");
  if (gate && gate.length > 0) {
    out.gate = gate;
  }
  const since = url.searchParams.get("since");
  if (since && since.length > 0) {
    const ms = Date.parse(since);
    if (Number.isFinite(ms)) {
      out.since = ms;
    }
  }
  return out;
}

function authorizeSetup(request: Request, env: Env): boolean {
  if (!env.SETUP_SECRET) {
    return false;
  }
  const provided = request.headers.get("X-Setup-Secret");
  if (!provided) {
    return false;
  }
  return timingSafeEqual(provided, env.SETUP_SECRET);
}

function findVerificationToken(parsed: Record<string, unknown>): string | null {
  const direct = parsed.verification_token;
  if (typeof direct === "string" && direct.length > 0) return direct;
  const camel = parsed.verificationToken;
  if (typeof camel === "string" && camel.length > 0) return camel;
  const data = parsed.data;
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (typeof d.verification_token === "string" && d.verification_token.length > 0) {
      return d.verification_token;
    }
    if (typeof d.verificationToken === "string" && d.verificationToken.length > 0) {
      return d.verificationToken;
    }
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (
      typeof v === "string" &&
      v.startsWith("secret_") &&
      (k.toLowerCase().includes("token") || k.toLowerCase().includes("verification"))
    ) {
      return v;
    }
  }
  return null;
}

async function verifyNotionSignature(
  rawBody: string,
  signatureHeader: string | null,
  verificationToken: string,
): Promise<boolean> {
  if (!signatureHeader?.startsWith("sha256=")) return false;
  const expectedHex = signatureHeader.slice("sha256=".length);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(verificationToken),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody),
  );
  const computed = [...new Uint8Array(mac)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  if (computed.length !== expectedHex.length) return false;
  let mismatch = 0;
  for (let i = 0; i < computed.length; i++) {
    mismatch |= computed.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return mismatch === 0;
}

function cosAuthHeader(env: Env): string {
  return bearerHeader(env.COS_WEBHOOK_AUTHORIZATION);
}

/** One KV write per attempt: `forward_history[0]` is the last forward (`/setup/last-forward` reads it). */
async function recordForward(env: Env, result: Record<string, unknown>): Promise<void> {
  try {
    const raw = await env.RELAY_KV.get(FORWARD_HISTORY_KEY);
    const hist: unknown[] = raw ? (JSON.parse(raw) as unknown[]) : [];
    hist.unshift(result);
    await env.RELAY_KV.put(
      FORWARD_HISTORY_KEY,
      JSON.stringify(hist.slice(0, FORWARD_HISTORY_MAX)),
    );
  } catch {}
}

async function forwardRaw(
  env: Env,
  body: string,
  signature: string | null,
  notionType: string | null,
  meta: Record<string, unknown> = {},
): Promise<number> {
  const forwardHeaders: Record<string, string> = {
    "content-type": "application/json",
    authorization: cosAuthHeader(env),
  };
  if (signature) forwardHeaders["x-notion-signature"] = signature;

  const upstream = await fetch(env.COS_WEBHOOK_URL, {
    method: "POST",
    headers: forwardHeaders,
    body,
  });
  const upstreamText = await upstream.text();
  const result = {
    at: new Date().toISOString(),
    event: "forwarded",
    status: upstream.status,
    notion_type: notionType,
    upstream_preview: upstreamText.slice(0, 200),
    ...meta,
  };
  await recordForward(env, result);
  console.log(
    JSON.stringify({
      event: result.event,
      status: result.status,
      notion_type: result.notion_type,
      coalesce: meta.coalesce ?? false,
      count: meta.count,
    }),
  );
  return upstream.status;
}

async function readBuffer(env: Env): Promise<CoalesceItem[]> {
  try {
    const raw = await env.RELAY_KV.get(COALESCE_BUF_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CoalesceItem[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeBuffer(env: Env, items: CoalesceItem[]): Promise<void> {
  if (items.length === 0) {
    try {
      await env.RELAY_KV.delete(COALESCE_BUF_KEY);
    } catch {}
    return;
  }
  await env.RELAY_KV.put(COALESCE_BUF_KEY, JSON.stringify(items.slice(-COALESCE_MAX)));
}

async function clearCoalesceLock(env: Env): Promise<void> {
  try {
    await env.RELAY_KV.delete(COALESCE_LOCK_KEY);
  } catch {}
}

async function tryAcquireFlushLock(env: Env): Promise<string | null> {
  const token = crypto.randomUUID();
  await env.RELAY_KV.put(COALESCE_FLUSHING_KEY, token, { expirationTtl: kvTtl(120) });
  const current = await env.RELAY_KV.get(COALESCE_FLUSHING_KEY);
  if (current !== token) {
    return null;
  }
  return token;
}

async function releaseFlushLock(env: Env, token: string | null): Promise<void> {
  if (!token) {
    return;
  }
  try {
    const current = await env.RELAY_KV.get(COALESCE_FLUSHING_KEY);
    if (current === token) {
      await env.RELAY_KV.delete(COALESCE_FLUSHING_KEY);
    }
  } catch {}
}

async function restoreToBuffer(env: Env, items: CoalesceItem[], failed = false): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let keep = items;
  if (failed) {
    const now = Date.now();
    keep = [];
    let dropped = 0;
    for (const it of items) {
      const attempts = (it.attempts ?? 0) + 1;
      if (attempts >= COALESCE_MAX_ATTEMPTS) {
        dropped += 1;
        continue;
      }
      keep.push({ ...it, attempts, next_at: now + coalesceRetryDelayMs(attempts) });
    }
    if (dropped > 0) {
      console.log(JSON.stringify({ event: "coalesce_dropped", count: dropped, attempts: COALESCE_MAX_ATTEMPTS }));
    }
  }
  const current = await readBuffer(env);
  await writeBuffer(env, [...keep, ...current]);
}

/** Atomically claim the current buffer snapshot for forwarding (clears KV buffer). */
async function claimBatch(env: Env): Promise<CoalesceItem[]> {
  const items = await readBuffer(env);
  if (items.length === 0) {
    return [];
  }
  await writeBuffer(env, []);
  return items;
}


async function flushCoalesce(env: Env): Promise<boolean> {
  // Reads are cheap; skip the lock writes when a failed batch is still backing off.
  const pending = await readBuffer(env);
  if (pending.length > 0 && coalesceBackingOff(pending)) {
    console.log(JSON.stringify({ event: "coalesce_backoff", count: pending.length, next_at: pending[0]?.next_at }));
    return true;
  }
  const flushToken = await tryAcquireFlushLock(env);
  if (!flushToken) {
    console.log(JSON.stringify({ event: "coalesce_flush_skipped_busy" }));
    return true;
  }

  let claimed: CoalesceItem[] = [];
  try {
    claimed = await claimBatch(env);

    if (claimed.length === 0) {
      console.log(JSON.stringify({ event: "coalesce_flush_empty" }));
      await clearCoalesceLock(env);
      return true;
    }

    if (!env.COS_WEBHOOK_URL || !env.COS_WEBHOOK_AUTHORIZATION) {
      await restoreToBuffer(env, claimed);
      await recordForward(env, {
        at: new Date().toISOString(),
        event: "relay_not_configured",
        coalesce: true,
        count: claimed.length,
      });
      await clearCoalesceLock(env);
      return false;
    }

    let status: number;
    try {
      if (claimed.length === 1) {
        const only = claimed[0];
        status = await forwardRaw(env, only.body, only.signature, only.notion_type, {
          coalesce: false,
          count: 1,
        });
      } else {
        const events = claimed.map((it) => {
          try {
            return JSON.parse(it.body);
          } catch {
            return { raw: it.body.slice(0, 500), parseOk: false, at: it.at };
          }
        });
        const batchBody = JSON.stringify({
          coalesce: true,
          window_ms: COALESCE_MS,
          count: events.length,
          types: claimed.map((i) => i.notion_type),
          events,
        });
        status = await forwardRaw(env, batchBody, null, "coalesce.batch", {
          coalesce: true,
          count: events.length,
          sigOk: null,
        });
      }
    } catch (err) {
      await restoreToBuffer(env, claimed, true);
      await recordForward(env, {
        at: new Date().toISOString(),
        event: "coalesce_forward_failed",
        coalesce: true,
        count: claimed.length,
        error: String(err),
      });
      console.log(JSON.stringify({ event: "coalesce_forward_failed", error: String(err) }));
      await clearCoalesceLock(env);
      return false;
    }

    if (status >= 200 && status < 300) {
      await clearCoalesceLock(env);
      return true;
    }

    // forwardRaw already recorded this attempt (status + upstream preview): no second history write.
    await restoreToBuffer(env, claimed, true);
    console.log(JSON.stringify({ event: "coalesce_forward_non_2xx", status, count: claimed.length }));
    await clearCoalesceLock(env);
    return false;
  } finally {
    await releaseFlushLock(env, flushToken);
  }
}

async function enqueueAndSchedule(
  env: Env,
  ctx: ExecutionContext,
  item: CoalesceItem,
): Promise<void> {
  const buf = await readBuffer(env);
  buf.push(item);
  await writeBuffer(env, buf);

  const already = await env.RELAY_KV.get(COALESCE_LOCK_KEY);
  if (already) {
    console.log(
      JSON.stringify({
        event: "coalesce_buffered",
        notion_type: item.notion_type,
        buffer_size: buf.length,
        flush_already_scheduled: true,
      }),
    );
    return;
  }

  await env.RELAY_KV.put(COALESCE_LOCK_KEY, new Date().toISOString(), {
    expirationTtl: kvTtl(180),
  });
  console.log(
    JSON.stringify({
      event: "coalesce_flush_scheduled",
      notion_type: item.notion_type,
      buffer_size: buf.length,
      wait_ms: COALESCE_MS,
    }),
  );

  ctx.waitUntil(
    (async () => {
      await new Promise((r) => setTimeout(r, COALESCE_MS));
      try {
        const flushed = await flushCoalesce(env);
        if (!flushed) {
          await clearCoalesceLock(env);
        }
      } catch (err) {
        console.log(JSON.stringify({ event: "coalesce_flush_failed", error: String(err) }));
        await clearCoalesceLock(env);
      }
    })(),
  );
}

export default {
  async fetch(request: Request, rawEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const env = withMeteredKv(rawEnv);
    try {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, service: "notion-comments-relay", coalesce_ms: COALESCE_MS });
      }

      if (request.method === "GET" && url.pathname === "/setup/verification-token") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const token =
          (await env.RELAY_KV.get(TOKEN_KEY)) ?? env.NOTION_VERIFICATION_TOKEN ?? null;
        if (!token) {
          return json({
            ok: false,
            message: "No verification_token stored yet. Create the Notion subscription first.",
          });
        }
        return json({ ok: true, verification_token: token });
      }

      if (request.method === "POST" && url.pathname === "/setup/verification-token") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        let body: Record<string, unknown> = {};
        try {
          body = (await request.json()) as Record<string, unknown>;
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        const nextToken = findVerificationToken(body);
        if (!nextToken) {
          return json({ error: "verification_token required" }, 400);
        }
        await env.RELAY_KV.put(TOKEN_KEY, nextToken);
        console.log(JSON.stringify({ event: "verification_token_rotated", hasToken: true }));
        return json({ ok: true, rotated: true });
      }

      if (request.method === "GET" && url.pathname === "/setup/last-post") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const raw = await env.RELAY_KV.get(LAST_POST_KEY);
        if (!raw) return json({ ok: false, message: "No POST captured yet." });
        return json({ ok: true, last: JSON.parse(raw) });
      }

      if (request.method === "GET" && url.pathname === "/setup/last-forward") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const hist = await env.RELAY_KV.get(FORWARD_HISTORY_KEY);
        const first = hist ? (JSON.parse(hist) as unknown[])[0] : undefined;
        // Legacy key, written before forward_history became the single record.
        const raw = first === undefined ? await env.RELAY_KV.get(LAST_FORWARD_KEY) : null;
        const last = first ?? (raw ? JSON.parse(raw) : undefined);
        if (last === undefined) return json({ ok: false, message: "No forward attempt recorded yet." });
        return json({ ok: true, last });
      }

      if (request.method === "GET" && url.pathname === "/setup/forward-history") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const raw = await env.RELAY_KV.get(FORWARD_HISTORY_KEY);
        return json({ ok: true, history: raw ? JSON.parse(raw) : [] });
      }

      if (request.method === "GET" && url.pathname === "/setup/dropped-events") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const listed = await listDroppedEvents(env, parseDroppedEventsListQuery(url));
        if (!listed.ok) {
          const status =
            listed.error === "gate_log_do_unavailable" || listed.error === "gate_log_do_timeout"
              ? 503
              : 500;
          return json({ ok: false, error: listed.error }, status);
        }
        return json({ ok: true, dropped: listed.dropped });
      }

      if (request.method === "GET" && url.pathname === "/setup/last-unsigned") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const raw = await env.RELAY_KV.get(LAST_POST_KEY);
        if (!raw) return json({ ok: false, message: "No POST captured yet." });
        return json({ ok: true, last: JSON.parse(raw) });
      }

      if (request.method === "POST" && url.pathname === "/setup/flush-coalesce") {
        if (!authorizeSetup(request, env)) {
          return json({ error: "unauthorized" }, 401);
        }
        const flushed = await flushCoalesce(env);
        return json({ ok: true, flushed });
      }

      if (url.pathname === PLAN_APPROVED_PATH) {
        if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405);
        return await handlePlanApprovedAutomation(request, env);
      }

      if (request.method !== "POST") {
        return json({ error: "method_not_allowed" }, 405);
      }

      const rawBody = await request.text();
      let parsed: Record<string, unknown> = {};
      let parseOk = true;
      try {
        parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
      } catch {
        parseOk = false;
      }

      const signature = request.headers.get("X-Notion-Signature");
      const token = parseOk ? findVerificationToken(parsed) : null;
      const notionType =
        typeof parsed.type === "string"
          ? parsed.type
          : typeof parsed.event_name === "string"
            ? parsed.event_name
            : null;

      const debug = {
        at: new Date().toISOString(),
        parseOk,
        len: rawBody.length,
        keys: parseOk ? Object.keys(parsed) : [],
        hasVerificationToken: Boolean(token),
        hasSignature: Boolean(signature),
        contentType: request.headers.get("content-type"),
        userAgent: request.headers.get("user-agent"),
        bodyPreview: rawBody.slice(0, 500),
        notion_type: notionType,
      };
      // Throttled (≤1/min/isolate): an unconditional PUT per webhook exceeded the KV write budget.
      if (claimDebugCaptureSlot()) {
        try {
          await env.RELAY_KV.put(LAST_POST_KEY, JSON.stringify(debug));
        } catch (err) {
          console.log(JSON.stringify({ event: "debug_kv_put_failed", error: String(err) }));
        }
      }

      const ua = (request.headers.get("user-agent") || "").toLowerCase();
      const fromNotion = ua.includes("notion") || Boolean(signature);
      if (token && fromNotion) {
        const existingToken = await env.RELAY_KV.get(TOKEN_KEY);
        if (!existingToken) {
          try {
            await env.RELAY_KV.put(TOKEN_KEY, token);
            console.log(
              JSON.stringify({
                event: "notion_handshake_stored",
                hasToken: true,
                hasSignature: Boolean(signature),
              }),
            );
          } catch (err) {
            console.log(JSON.stringify({ event: "handshake_kv_put_failed", error: String(err) }));
          }
        } else {
          console.log(
            JSON.stringify({
              event: "notion_handshake_ignored_existing_token",
              hasToken: true,
            }),
          );
        }
        return new Response("ok", { status: 200 });
      }
      if (token && !fromNotion) {
        console.log(JSON.stringify({ event: "ignored_non_notion_token_post", ua }));
        return new Response("ok", { status: 200 });
      }

      if (!signature) {
        console.log(
          JSON.stringify({
            event: "unsigned_post_ack",
            keys: debug.keys,
            len: debug.len,
            parseOk,
          }),
        );
        return new Response("ok", { status: 200 });
      }

      const storedToken =
        (await env.RELAY_KV.get(TOKEN_KEY)) ?? env.NOTION_VERIFICATION_TOKEN ?? "";
      let sigOk: boolean | null = null;
      if (storedToken) {
        sigOk = await verifyNotionSignature(rawBody, signature, storedToken);
        if (!sigOk) {
          const fail = {
            at: new Date().toISOString(),
            event: "signature_fail",
            notion_type: notionType,
            hasToken: true,
          };
          await recordForward(env, fail);
          console.log(JSON.stringify(fail));
          return new Response("ok", { status: 200 });
        }
      } else {
        const fail = {
          at: new Date().toISOString(),
          event: "no_verification_token",
          notion_type: notionType,
        };
        await recordForward(env, fail);
        console.log(JSON.stringify(fail));
        return new Response("ok", { status: 200 });
      }

      // Defense in depth: subscription should already omit these.
      if (notionType === "page.deleted" || notionType === "page.undeleted") {
        const dropped = {
          at: new Date().toISOString(),
          event: "dropped_deleted_event",
          notion_type: notionType,
          sigOk,
        };
        await recordForward(env, dropped);
        console.log(JSON.stringify(dropped));
        const pageLifecycleDropped = buildRecordDroppedInput({
          parsed,
          rawBody,
          notionType,
          gate: "page_lifecycle",
          reason: notionType ?? "page_lifecycle",
        });
        if (pageLifecycleDropped) {
          await recordDroppedEvent(env, pageLifecycleDropped);
        }
        return new Response("ok", { status: 200 });
      }

      if (!env.COS_WEBHOOK_URL || !env.COS_WEBHOOK_AUTHORIZATION) {
        const fail = { at: new Date().toISOString(), event: "relay_not_configured" };
        await recordForward(env, fail);
        console.log(JSON.stringify(fail));
        return new Response("ok", { status: 200 });
      }

      let cosDrop: string | null = null;
      let liveClef: ClefGateResult | null = null;
      let forwardGateCtx: ReturnType<typeof buildGateContext> | null = null;
      // One Notion page GET per page per request, shared by the prefilter and the shadow gates.
      const fetchScope = crypto.randomUUID();
      if (parseOk) {
        try {
          const gateCtx = buildGateContext(parsed, notionType, rawBody, env);
          forwardGateCtx = gateCtx;
          gateCtx.fetchScope = fetchScope;
          if (gateLogBlocksForward(true, gateCtx, env)) {
            const dropped = {
              at: new Date().toISOString(),
              event: "dropped_gate_log_event",
              notion_type: notionType,
              reason: GATE_LOG_DROP_REASON,
              sigOk,
            };
            await recordForward(env, dropped);
            console.log(JSON.stringify(dropped));
            const gateLogDropped = buildRecordDroppedInput({
              parsed,
              rawBody,
              notionType,
              eventKey: gateCtx.eventKey,
              gate: "gate_log",
              reason: GATE_LOG_DROP_REASON,
            });
            if (gateLogDropped) {
              await recordDroppedEvent(env, gateLogDropped);
            }
            return new Response("ok", { status: 200 });
          }
          // Deterministic echo + untracked-property filter (LOCK-69, LIVE): before the CoS pre-filter,
          // the shadow wake gates (Clef) and coalesce/enqueue. A drop is 200, wakes nobody, and writes ONE
          // deterministic rule_skip row to gate_log synchronously (no Workers AI on the request path). A
          // sample of drops is then scored by Clef shadow-only in waitUntil (clef-echo-skip-shadow.ts).
          // The LOCK-39 check may GET the comment body (~3 s, fail open). No recordForward KV write on drops.
          const echoCfg = echoFilterConfigFromEnv(env);
          const echoText = await resolveEchoCommentText(env, parsed, gateCtx, echoCfg);
          const echoVerdict = decideEchoFilter(parsed, gateCtx, echoCfg, echoText.text);
          await logEchoFilter(env, gateCtx, echoVerdict, echoCfg, echoText.outcome);
          if (echoVerdict.decision === "drop") {
            // Shadow gates (which normally ship pending gate_log rows) don't run on a drop: ship the
            // rule_skip row now, before returning (fail-open; DO RPC has its own 2 s timeout).
            try {
              await flushGateLogRing(env);
            } catch {
              // fail-open
            }
            // Shadow-only Clef score of a sample of drops; after the response, never changes it.
            try {
              ctx.waitUntil(runEchoSkipClefShadow(env, gateCtx, parsed, echoVerdict));
            } catch {
              // fail-open
            }
            const echoDropped = buildRecordDroppedInput({
              parsed,
              rawBody,
              notionType,
              eventKey: gateCtx.eventKey,
              gate: "echo_filter",
              reason: echoVerdict.reason,
            });
            if (echoDropped) {
              await recordDroppedEvent(env, echoDropped);
            }
            return new Response("ok", { status: 200 });
          }
          // CoS pre-filter, after the gate-log drop (so dropped gate_log events are not counted) and
          // after the page fetch. SHADOW by default (log would_drop, forward anyway); LIVE drops.
          try {
            const verdict = await decideCosPrefilterAfterFetch(env, gateCtx, parsed);
            await logCosPrefilter(env, gateCtx, verdict);
            if (verdict.decision === "would_drop" && cosPrefilterLive(env)) cosDrop = verdict.reason;
          } catch {
            // fail-open: forward
          }
        } catch (gateErr) {
          const gateErrorName = gateErr instanceof Error ? gateErr.name : "Error";
          console.log(
            JSON.stringify({
              event: "gate_forward_context_error",
              error: gateErrorName,
              notion_type: notionType,
            }),
          );
        }
        try {
          const shadow = runShadowWakeGates(env, parsed, notionType, rawBody, true, fetchScope);
          ctx.waitUntil(shadow);
          // Live Clef skip (per-event env flags): bounded wait for the shadow Clef verdict. Timeout / error ⇒ forward.
          if (!cosDrop && wantsClefLiveVerdictAwait(env, notionType)) {
            const kvBlocks = await kvExplicitlyBlocksClefLiveSkip(env);
            if (!kvBlocks) {
              liveClef = await awaitClefVerdict(shadow, readClefLiveDecisionTimeoutMs(env));
            }
          }
        } catch (shadowErr) {
          const shadowErrorName = shadowErr instanceof Error ? shadowErr.name : "Error";
          console.log(
            JSON.stringify({
              event: "shadow_wake_schedule_error",
              error: shadowErrorName,
              notion_type: notionType,
            }),
          );
        }
      } else {
        try {
          ctx.waitUntil(runShadowWakeGates(env, {}, notionType, rawBody, false));
        } catch (shadowErr) {
          const shadowErrorName = shadowErr instanceof Error ? shadowErr.name : "Error";
          console.log(
            JSON.stringify({
              event: "shadow_wake_schedule_error",
              error: shadowErrorName,
              notion_type: notionType,
            }),
          );
        }
      }

      if (cosDrop) {
        // Shadow gates above still ran and logged; only the CoS wake is skipped.
        const dropped = {
          at: new Date().toISOString(),
          event: "dropped_cos_prefilter",
          notion_type: notionType,
          reason: cosDrop,
          sigOk,
        };
        await recordForward(env, dropped);
        console.log(JSON.stringify(dropped));
        const cosDropped = buildRecordDroppedInput({
          parsed,
          rawBody,
          notionType,
          eventKey: forwardGateCtx?.eventKey,
          gate: "cos_prefilter",
          reason: cosDrop,
        });
        if (cosDropped) {
          await recordDroppedEvent(env, cosDropped);
        }
        return new Response("ok", { status: 200 });
      }

      if (isLiveSkipVerdict(liveClef)) {
        // Clef page.created skip is LIVE: the shadow rows are logged; only the CoS wake is skipped.
        await logClefLiveSkip(env, liveClef);
        const clefDropped = buildRecordDroppedInput({
          parsed,
          rawBody,
          notionType,
          eventKey: liveClef.entry.event_key ?? forwardGateCtx?.eventKey,
          gate: "clef_live_skip",
          reason: liveClef.liveSkipKind ?? "page_created",
        });
        if (clefDropped) {
          await recordDroppedEvent(env, clefDropped);
        }
        return new Response("ok", { status: 200 });
      }

      await enqueueAndSchedule(env, ctx, {
        at: new Date().toISOString(),
        notion_type: notionType,
        body: rawBody,
        signature,
      });
      return new Response("ok", { status: 200 });
    } catch (err) {
      console.log(JSON.stringify({ event: "unhandled", error: String(err) }));
      return new Response("ok", { status: 200 });
    }
  },

  async scheduled(_controller: ScheduledController, rawEnv: Env, _ctx: ExecutionContext): Promise<void> {
    const env = withMeteredKv(rawEnv);
    // Cron: if this isolate holds gate_log rows old enough (paced age check), flush them (capped; fail-open).
    await flushGateLogRing(env);
    try {
      // KV budget: the 1/min cron used to PUT the flush lock every tick (~1,440 writes/day)
      // even with nothing buffered. Reads are cheap; only lock + flush when there is work.
      const buf = await readBuffer(env);
      if (buf.length === 0 || coalesceBackingOff(buf)) {
        return;
      }
      const flushed = await flushCoalesce(env);
      if (!flushed) {
        await clearCoalesceLock(env);
      }
    } catch (err) {
      console.log(JSON.stringify({ event: "coalesce_scheduled_flush_failed", error: String(err) }));
      await clearCoalesceLock(env);
    }
  },
};
