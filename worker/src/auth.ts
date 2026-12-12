import type { AppEnv } from "./env";
import type { UserRow } from "./db";
import { newId, randomToken, sha256Hex, nowSec } from "./util";

export const KEY_PREFIX = "sohook_";

/** A new account is one API key: no sign-up, no email. POST /v1/keys calls this, rate-limited per IP. */
export async function createAccount(env: AppEnv): Promise<{ userId: string; key: string }> {
  const userId = newId("usr");
  const key = KEY_PREFIX + randomToken(24);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users (id, created_at) VALUES (?, ?)").bind(userId, nowSec()),
    env.DB.prepare("INSERT INTO api_keys (key_hash, user_id, created_at) VALUES (?, ?, ?)").bind(await sha256Hex(key), userId, nowSec()),
  ]);
  return { userId, key };
}

/** The key comes from `Authorization: Bearer sohook_…`, or `?key=` for MCP clients that can't set headers. */
export function keyFromRequest(req: Request): string | null {
  const h = req.headers.get("authorization");
  if (h?.toLowerCase().startsWith("bearer ")) return h.slice(7).trim();
  return new URL(req.url).searchParams.get("key");
}

export async function authenticate(env: AppEnv, req: Request): Promise<UserRow | null> {
  const key = keyFromRequest(req);
  if (!key?.startsWith(KEY_PREFIX)) return null;
  return env.DB.prepare("SELECT u.* FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ? AND k.revoked_at IS NULL")
    .bind(await sha256Hex(key))
    .first<UserRow>();
}
