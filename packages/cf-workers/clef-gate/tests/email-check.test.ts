import { afterEach, describe, expect, test } from "bun:test";
import worker from "../src/index.js";
import {
  emailCheckDecision,
  gradeFromKv,
  gradeJoined,
  handleEmailCheck,
  OUTCOME_PREFIX,
  processOutcome,
  RING_PREFIX,
  type EmailShadowLogEntry,
} from "../src/shadow.js";
import { answers, captureLogs, HASH_NOFLASH, makeEnv, payload } from "./helpers.js";

let cap: ReturnType<typeof captureLogs> | null = null;
afterEach(() => {
  cap?.restore();
  cap = null;
});

const NO_WAIT = { sleep: async () => {} };

const ctx = (): ExecutionContext =>
  ({ waitUntil: () => {}, passThroughOnException() {} } as unknown as ExecutionContext);

const req = (path: string, auth: string, method = "POST", body?: string): Request =>
  new Request(`https://w.example${path}`, {
    method,
    headers: { authorization: auth, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body } : {}),
  });

function checkPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base = payload() as Record<string, unknown>;
  delete base.triage;
  return { ...base, ...overrides };
}

describe("email-check", () => {
  test("emailCheckDecision invariant", () => {
    expect(emailCheckDecision("live", "would_skip", null)).toBe("skip");
    expect(emailCheckDecision("live", "would_skip", "money")).toBe("no_skip");
    expect(emailCheckDecision("live", "error", null)).toBe("no_skip");
    expect(emailCheckDecision("shadow", "would_skip", null)).toBe("no_skip");
    expect(emailCheckDecision("live", "fyi", null)).toBe("no_skip");
    expect(emailCheckDecision("live", "would_skip", null, true)).toBe("no_skip");
  });

  test("live mode + would_skip ⇒ decision skip; shadow ⇒ no_skip", async () => {
    cap = captureLogs();
    const { env, kv } = makeEnv(answers(), { "clef:mode:clef_email": "live" });
    const r = await handleEmailCheck(env, JSON.stringify(checkPayload()), NO_WAIT);
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      logged: true,
      mode: "live",
      decision: "skip",
      label: "would_skip",
      override: null,
    });
    const row = JSON.parse(kv.data.get(`${RING_PREFIX}${HASH_NOFLASH}`) ?? "{}") as EmailShadowLogEntry;
    expect(row.shadow_label).toBe("would_skip");
    expect(row.mode).toBe("live");
  });

  test("optional triage omitted; outcome later joins for grading", async () => {
    cap = captureLogs();
    const { env, kv } = makeEnv(answers());
    await handleEmailCheck(env, JSON.stringify(checkPayload()), NO_WAIT);
    const decision = JSON.parse(kv.data.get(`${RING_PREFIX}${HASH_NOFLASH}`) ?? "{}") as EmailShadowLogEntry;
    expect(decision.triage_disposition).toBeNull();
    await processOutcome(
      env,
      JSON.stringify({ msg_id_hash: HASH_NOFLASH, disposition: "archive_fyi", escalated: false }),
    );
    const g = await gradeFromKv(env.CLEF_KV, HASH_NOFLASH);
    expect(g?.triage_disposition).toBe("archive_fyi");
    expect(g?.agree).toBe(true);
    expect(gradeJoined(decision, JSON.parse(kv.data.get(`${OUTCOME_PREFIX}${HASH_NOFLASH}`) ?? "{}"))?.false_skip).toBe(false);
  });

  test("trainspam_rescue outcome joins with pre-check decision", async () => {
    const { env, kv } = makeEnv(answers());
    await handleEmailCheck(env, JSON.stringify(checkPayload()), NO_WAIT);
    await processOutcome(
      env,
      JSON.stringify({ msg_id_hash: HASH_NOFLASH, disposition: "spam", source: "trainspam_rescue" }),
    );
    const g = await gradeFromKv(env.CLEF_KV, HASH_NOFLASH);
    expect(g?.triage_rescued).toBe(true);
  });

  test("grokbot exclusion: no KV row, excluded response", async () => {
    const { env, kv, calls } = makeEnv();
    const r = await handleEmailCheck(
      env,
      JSON.stringify(checkPayload({ override: "grokbot_inbox" })),
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      logged: false,
      decision: "no_skip",
      label: "escalate",
      override: "grokbot_inbox",
      reason: "excluded",
    });
    expect(calls.length).toBe(0);
    expect([...kv.data.keys()].some((k) => k.startsWith(RING_PREFIX))).toBe(false);
  });

  test("override ⇒ logged decision row, no Clef", async () => {
    const { env, kv, calls } = makeEnv();
    const r = await handleEmailCheck(env, JSON.stringify(checkPayload({ override: "money" })));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ logged: true, decision: "no_skip", label: "escalate", override: "money" });
    expect(calls.length).toBe(0);
    const row = JSON.parse(kv.data.get(`${RING_PREFIX}${HASH_NOFLASH}`) ?? "{}");
    expect(row.clef_called).toBe(false);
    expect(row.shadow_label).toBe("escalate");
  });

  test("gate off ⇒ gate_off without Clef or KV row", async () => {
    const { env, kv, calls } = makeEnv(answers(), { "clef:mode:clef_email": "off" });
    const r = await handleEmailCheck(env, JSON.stringify(checkPayload()));
    expect(r.body).toMatchObject({
      logged: false,
      mode: "off",
      decision: "no_skip",
      reason: "gate_off",
    });
    expect(calls.length).toBe(0);
    expect(kv.data.has(`${RING_PREFIX}${HASH_NOFLASH}`)).toBe(false);
  });

  test("duplicate finished hash ⇒ duplicate true, no second Clef call", async () => {
    const { env, calls } = makeEnv(answers());
    await handleEmailCheck(env, JSON.stringify(checkPayload()), NO_WAIT);
    expect(calls.length).toBe(1);
    const r = await handleEmailCheck(env, JSON.stringify(checkPayload()), NO_WAIT);
    expect(r.body).toMatchObject({ duplicate: true, decision: "no_skip", logged: false });
    expect(calls.length).toBe(1);
  });

  test("HTTP route uses same bearer as email-shadow", async () => {
    const { env } = makeEnv(answers());
    expect((await worker.fetch(req("/clef/email-check", "Bearer wrong"), env, ctx())).status).toBe(401);
    const ok = await worker.fetch(
      req("/clef/email-check", "Bearer tok-123", "POST", JSON.stringify(checkPayload())),
      env,
      ctx(),
    );
    expect(ok.status).toBe(200);
  });
});