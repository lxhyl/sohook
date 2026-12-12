import type { AppEnv } from "./env";
import { intVar } from "./env";
import { pauseAlert } from "./events";
import { hmacHex, nowSec } from "./util";

const BACKOFF = [30, 120, 600, 3600, 6 * 3600]; // seconds after attempts 1..5; then the delivery fails for good
const FAILED_EVENTS_BEFORE_PAUSE = 3; // failed-for-good deliveries per alert per day
export const USER_AGENT = "SoHook/0.1 (+https://sohook.ozlab.xyz)";

/** Each account's signing secret is derived from SIGNING_SECRET, so nothing extra is stored. */
export async function signingSecret(env: AppEnv, userId: string): Promise<string> {
  if (!env.SIGNING_SECRET) throw new Error("SIGNING_SECRET is not set");
  return `whsec_${(await hmacHex(env.SIGNING_SECRET, `hook:${userId}`)).slice(0, 48)}`;
}

export const VERIFY_HOWTO =
  "Each POST carries x-sohook-event-id, x-sohook-timestamp and x-sohook-signature: sha256=HMAC_SHA256(signing_secret, `${timestamp}.${raw body}`) in hex. " +
  "Reject a bad signature or an old timestamp; deduplicate on the event id (deliveries are retried).";

/** The x-sohook-timestamp and x-sohook-signature values for one attempt. */
export async function signBody(env: AppEnv, userId: string, body: string): Promise<{ ts: string; sig: string }> {
  const ts = String(nowSec());
  return { ts, sig: `sha256=${await hmacHex(await signingSecret(env, userId), `${ts}.${body}`)}` };
}

export async function postHook(env: AppEnv, url: string, eventId: string, signed: { ts: string; sig: string }, body: string, fetcher: typeof fetch = fetch): Promise<number> {
  const { ts, sig } = signed;
  const res = await fetcher(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      "x-sohook-event-id": eventId,
      "x-sohook-timestamp": ts,
      "x-sohook-signature": sig,
    },
    body,
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  return res.status;
}

interface Due {
  event_id: string;
  alert_id: string;
  url: string;
  attempts: number;
  user_id: string;
  payload_json: string;
}

/**
 * Sends deliveries that are due: the event IDs given, or any due ones (the cron's job), at most
 * `limit` of them. Each costs one fetch and one D1 query (two more when it pauses the alert), so a
 * small limit keeps an invocation under Workers Free's 50 subrequests. The rest wait for the next run.
 */
export async function deliverPending(
  env: AppEnv,
  opts: { eventIds?: string[]; limit?: number; fetcher?: typeof fetch } = {},
): Promise<{ sent: number; failed: number }> {
  const limit = opts.limit ?? intVar(env.DELIVERIES_PER_RUN, 10);
  const now = nowSec();
  // Only for alerts still active: a delete or pause closes the queue, this covers one that lands mid-run.
  const select =
    "SELECT d.event_id, d.alert_id, d.url, d.attempts, e.user_id, e.payload_json FROM deliveries d JOIN events e ON e.id = d.event_id JOIN alerts a ON a.id = d.alert_id AND a.active = 1 WHERE d.status = 'pending'";
  const rows = opts.eventIds?.length
    ? (await env.DB.prepare(`${select} AND d.event_id IN (${opts.eventIds.map(() => "?").join(",")}) LIMIT ?`).bind(...opts.eventIds, limit).all<Due>()).results
    : (await env.DB.prepare(`${select} AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?) LIMIT ?`).bind(now, limit).all<Due>()).results;

  let sent = 0;
  let failed = 0;
  for (const r of rows) {
    let status: number | null = null;
    let error: string | null = null;
    const signed = await signBody(env, r.user_id, r.payload_json);
    try {
      status = await postHook(env, r.url, r.event_id, signed, r.payload_json, opts.fetcher);
      if (status < 200 || status >= 300) error = `HTTP ${status}`;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    if (!error) {
      await env.DB.prepare("UPDATE deliveries SET status = 'sent', attempts = attempts + 1, last_status = ?, last_error = NULL, signed_at = ?, signature = ? WHERE event_id = ?")
        .bind(status, Number(signed.ts), signed.sig, r.event_id)
        .run();
      sent++;
      continue;
    }
    failed++;
    const attempts = r.attempts + 1;
    // 410 Gone means "stop sending": honour it at once, for the whole alert.
    const delay = status === 410 ? undefined : BACKOFF[attempts - 1];
    // The update and the alert's failure count go in one batch: one query against the limit.
    const [, recent] = await env.DB.batch<{ n: number }>([
      env.DB.prepare(
        "UPDATE deliveries SET status = ?, attempts = ?, last_status = ?, last_error = ?, next_attempt_at = ?, signed_at = ?, signature = ? WHERE event_id = ?",
      ).bind(delay === undefined ? "failed" : "pending", attempts, status, error.slice(0, 300), delay === undefined ? null : now + delay, Number(signed.ts), signed.sig, r.event_id),
      env.DB.prepare("SELECT COUNT(*) AS n FROM deliveries d JOIN events e ON e.id = d.event_id WHERE d.alert_id = ? AND d.status = 'failed' AND e.created_at > ?").bind(
        r.alert_id,
        now - 86400,
      ),
    ]);
    if (status === 410) {
      await pauseAlert(env, r.alert_id, "hook_url answered 410 Gone");
    } else if (delay === undefined && (recent?.results[0]?.n ?? 0) >= FAILED_EVENTS_BEFORE_PAUSE) {
      await pauseAlert(env, r.alert_id, `hook_url failed ${FAILED_EVENTS_BEFORE_PAUSE} deliveries in a day`);
    }
  }
  return { sent, failed };
}
