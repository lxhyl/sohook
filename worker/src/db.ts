import type { Filter } from "./filter";

export interface UserRow {
  id: string;
  created_at: number;
}

export interface AlertRow {
  id: string;
  user_id: string;
  type: "wallet_transfer" | "price_move";
  filter_json: string;
  hook_url: string;
  address: string | null;
  mint: string | null;
  asset_symbol: string | null;
  pool: string | null;
  summary: string;
  active: number;
  paused_reason: string | null;
  created_at: number;
  last_fired_at: number | null;
}

export interface EventRow {
  id: string;
  alert_id: string;
  user_id: string;
  status: "forwarded" | "suppressed";
  reason: string | null;
  message: string;
  payload_json: string;
  created_at: number;
}

export const alertFilter = (a: AlertRow): Filter => JSON.parse(a.filter_json) as Filter;

export async function getMeta(db: D1Database, key: string): Promise<string | null> {
  const r = await db.prepare("SELECT value FROM meta WHERE key = ?").bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function setMeta(db: D1Database, key: string, value: string): Promise<void> {
  await db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

export async function userById(db: D1Database, id: string): Promise<UserRow | null> {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
}

export async function activeAlertsForAddresses(db: D1Database, addresses: string[]): Promise<AlertRow[]> {
  if (addresses.length === 0) return [];
  const out: AlertRow[] = [];
  // D1 caps bound parameters per statement; stay well under it.
  for (let i = 0; i < addresses.length; i += 90) {
    const chunk = addresses.slice(i, i + 90);
    const rows = await db
      .prepare(`SELECT * FROM alerts WHERE active = 1 AND type = 'wallet_transfer' AND address IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk)
      .all<AlertRow>();
    out.push(...rows.results);
  }
  return out;
}

export const HELIUS_DIRTY = "helius_dirty";
export async function markHeliusDirty(db: D1Database): Promise<void> {
  await setMeta(db, HELIUS_DIRTY, "1");
}
