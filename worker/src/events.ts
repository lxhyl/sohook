import type { AppEnv } from "./env";
import { intVar } from "./env";
import type { AlertRow } from "./db";

export interface NewEvent {
  id: string;
  alert: AlertRow;
  status: "forwarded" | "suppressed";
  reason?: string;
  message: string;
  /** Exactly what gets POSTed: the compact event body (render.ts). */
  payload: Record<string, unknown>;
  at: number;
}

/** One D1 query (a batch counts as one against the Workers Free limit of 50 per invocation). */
/** Closes the deliveries still queued for an alert that is no longer active, so nothing more is POSTed for it. */
export function dropPendingDeliveries(db: D1Database, alertId: string, why: string): D1PreparedStatement {
  return db
    .prepare("UPDATE deliveries SET status = 'failed', last_error = ?, next_attempt_at = NULL WHERE alert_id = ? AND status = 'pending'")
    .bind(why, alertId);
}

export async function pauseAlert(env: AppEnv, alertId: string, reason: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE alerts SET active = 0, paused_reason = ? WHERE id = ? AND active = 1").bind(reason, alertId),
    dropPendingDeliveries(env.DB, alertId, "not sent: alert paused"),
    env.DB.prepare("INSERT INTO meta (key, value) VALUES ('helius_dirty', '1') ON CONFLICT(key) DO UPDATE SET value = '1'"),
  ]);
  console.log(`paused alert ${alertId}: ${reason}`);
}

/**
 * Stores events (an event's id makes a repeated push a no-op) and queues the POST to each alert's
 * hook_url, after the abuse limits. Two D1 queries however many events there are, plus one per
 * alert paused. Returns the ids of events with a delivery queued.
 */
export async function recordEvents(env: AppEnv, events: NewEvent[]): Promise<string[]> {
  if (events.length === 0) return [];
  const db = env.DB;
  const maxHour = intVar(env.MAX_EVENTS_PER_ALERT_HOUR, 60);
  const maxDay = intVar(env.MAX_DELIVERIES_PER_DAY, 500);

  // Counts as of before this batch: a burst can overshoot a cap by the size of one push.
  const alertIds = [...new Set(events.map((e) => e.alert.id))];
  const userIds = [...new Set(events.map((e) => e.alert.user_id))];
  const at = events[0]!.at;
  const counts = await db.batch<{ k: string; n: number }>([
    ...alertIds.map((id) => db.prepare("SELECT ? AS k, COUNT(*) AS n FROM events WHERE alert_id = ? AND status = 'forwarded' AND created_at > ?").bind(`a:${id}`, id, at - 3600)),
    ...userIds.map((id) => db.prepare("SELECT ? AS k, COUNT(*) AS n FROM events WHERE user_id = ? AND status = 'forwarded' AND created_at > ?").bind(`u:${id}`, id, at - 86400)),
  ]);
  const n = new Map(counts.map((r) => [r.results[0]!.k, r.results[0]!.n]));

  const paused = new Set<string>();
  const rows = events.map((e) => {
    let status = e.status;
    let reason = e.reason ?? null;
    if (status === "forwarded") {
      const a = `a:${e.alert.id}`;
      const u = `u:${e.alert.user_id}`;
      if ((n.get(a) ?? 0) >= maxHour) {
        paused.add(e.alert.id);
        status = "suppressed";
        reason = "alert paused: too many events";
      } else if ((n.get(u) ?? 0) >= maxDay) {
        status = "suppressed";
        reason = "daily delivery limit reached for this account";
      } else {
        n.set(a, (n.get(a) ?? 0) + 1);
        n.set(u, (n.get(u) ?? 0) + 1);
      }
    }
    return { e, status, reason };
  });

  // Per event: the event; its delivery if the stored event is forwarded (a repeat is ignored by the key); last_fired_at.
  const stmts = rows.flatMap(({ e, status, reason }) => [
    db
      .prepare("INSERT OR IGNORE INTO events (id, alert_id, user_id, status, reason, message, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .bind(e.id, e.alert.id, e.alert.user_id, status, reason, e.message, JSON.stringify(e.payload), e.at),
    db
      .prepare(
        "INSERT OR IGNORE INTO deliveries (event_id, alert_id, url, status, attempts) SELECT ?, ?, ?, 'pending', 0 WHERE EXISTS (SELECT 1 FROM events WHERE id = ? AND status = 'forwarded')",
      )
      .bind(e.id, e.alert.id, e.alert.hook_url, e.id),
    db.prepare("UPDATE alerts SET last_fired_at = ? WHERE id = ? AND ? = 'forwarded'").bind(e.at, e.alert.id, status),
  ]);
  const res = await db.batch(stmts);
  const ids = rows.filter((r, i) => r.status === "forwarded" && res[i * 3]!.meta.changes).map((r) => r.e.id);

  for (const id of paused) {
    await pauseAlert(env, id, `More than ${maxHour} events in an hour; this wallet is too busy for an alert. Narrow the filter (min_usd, asset) and create it again.`);
  }
  return ids;
}
