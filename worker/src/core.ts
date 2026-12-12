/**
 * The operations behind both front doors: the MCP tools and the REST API call these.
 */
import type { AppEnv } from "./env";
import { intVar } from "./env";
import { CoinGecko, CoinGeckoError, coingecko } from "./coingecko";
import { dropPendingDeliveries } from "./events";
import { markHeliusDirty, type AlertRow, type EventRow, type UserRow } from "./db";
import { signingSecret, VERIFY_HOWTO } from "./deliver";
import { checkHookUrl, HookUrlError, maskHookUrl } from "./hooks";
import { parseFilter, summarize, FilterError, type Filter } from "./filter";
import { Helius } from "./helius";
import { resolveAsset, knownSymbol, priceMint, NATIVE_SOL, WSOL_MINT, AssetError } from "./tokens";
import { newId, nowSec, shortAddr } from "./util";

export class UserError extends Error {}

export interface CreatedAlert {
  id: string;
  summary: string;
  filter: Filter;
  recent_activity?: unknown;
  signing: { secret: string; how_to_verify: string };
}

async function resolvePriceTarget(cg: CoinGecko, mint: string): Promise<{ pool: string; symbol: string | null }> {
  const pool = await cg.pricePool(mint === NATIVE_SOL ? WSOL_MINT : mint);
  if (!pool) {
    throw new UserError(
      `CoinGecko lists no Solana pool where ${mint} is the base token, so its price moves can't be watched. Stablecoins such as USDC are only ever the quote token.`,
    );
  }
  return { pool: pool.address, symbol: pool.symbol };
}

export async function createAlert(env: AppEnv, user: UserRow, input: unknown, opts: { cg?: CoinGecko; fetcher?: typeof fetch } = {}): Promise<CreatedAlert> {
  let f: Filter;
  let asset;
  try {
    f = parseFilter(input);
    asset = resolveAsset(f.asset);
    f.hook_url = checkHookUrl(env, f.hook_url).href;
  } catch (e) {
    if (e instanceof FilterError || e instanceof AssetError || e instanceof HookUrlError) throw new UserError(e.message);
    throw e;
  }
  if (f.type === "price_move" && asset.kind === "any") throw new UserError('price_move needs a specific asset: SOL or a token mint address, not "any".');

  const active = await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE user_id = ? AND active = 1").bind(user.id).first<{ n: number }>();
  const maxAlerts = intVar(env.MAX_ALERTS_PER_USER, 10);
  if ((active?.n ?? 0) >= maxAlerts) throw new UserError(`Limit reached: ${maxAlerts} active alerts per account. Delete one first.`);

  const cg = opts.cg ?? coingecko(env);
  const mint = asset.kind === "mint" ? asset.mint : null;
  let symbol = asset.kind === "mint" ? (asset.symbol ?? knownSymbol(asset.mint) ?? null) : null;
  let pool: string | null = null;

  if (f.type === "price_move") {
    const target = await resolvePriceTarget(cg, mint!).catch((e) => {
      if (e instanceof CoinGeckoError) throw new UserError(`CoinGecko lookup failed (HTTP ${e.status}); try again shortly.`);
      throw e;
    });
    pool = target.pool;
    symbol = symbol ?? target.symbol ?? shortAddr(mint!);
  } else {
    const watched = await env.DB.prepare("SELECT COUNT(DISTINCT address) AS n FROM alerts WHERE active = 1 AND type = 'wallet_transfer'").first<{ n: number }>();
    const already = await env.DB.prepare("SELECT 1 FROM alerts WHERE active = 1 AND address = ? LIMIT 1").bind(f.address).first();
    if (!already && (watched?.n ?? 0) >= intVar(env.MAX_WATCHED_WALLETS, 200)) {
      throw new UserError("The service is watching as many wallets as it can right now. Try again later.");
    }
    if (mint && mint !== NATIVE_SOL && !symbol) {
      const info = await cg.tokenInfo(mint).catch(() => null);
      symbol = info?.symbol ?? shortAddr(mint);
    }
  }

  const assetLabel = asset.kind === "any" ? "any" : symbol ?? shortAddr(mint!);
  const summary = summarize(f, assetLabel);
  const id = newId("al");
  await env.DB.prepare(
    "INSERT INTO alerts (id, user_id, type, filter_json, hook_url, address, mint, asset_symbol, pool, summary, active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
  )
    .bind(id, user.id, f.type, JSON.stringify(f), f.hook_url, f.type === "wallet_transfer" ? f.address : null, mint, symbol, pool, summary, nowSec())
    .run();

  const out: CreatedAlert = { id, summary, filter: { ...f, hook_url: maskHookUrl(f.hook_url) }, signing: { secret: await signingSecret(env, user.id), how_to_verify: VERIFY_HOWTO } };

  if (f.type === "wallet_transfer") {
    if (env.WATCH_TOKEN_ACCOUNTS === "true" && env.HELIUS_API_KEY) {
      try {
        const accounts = await new Helius(env.HELIUS_API_BASE, env.HELIUS_API_KEY, opts.fetcher).tokenAccountsByOwner(f.address);
        if (accounts.length) {
          await env.DB.batch(
            accounts.slice(0, 300).map((a) =>
              env.DB.prepare("INSERT OR IGNORE INTO token_accounts (account, owner, mint, created_at) VALUES (?, ?, ?, ?)").bind(a.account, f.address, a.mint, nowSec()),
            ),
          );
        }
      } catch (e) {
        console.error("token accounts lookup failed:", e instanceof Error ? e.message : e);
      }
    }
    await markHeliusDirty(env.DB);
    // Grounding: what CoinGecko already shows for this wallet, so the user can sanity-check it.
    try {
      const rows = await cg.walletTransfers(f.address);
      const relevant = rows.filter((r) => (f.direction === "any" || r.direction === f.direction) && (!mint || r.tokenAddress === priceMint(mint))).slice(0, 3);
      out.recent_activity = {
        source: "CoinGecko onchain wallet transfers (last 7 days, SPL tokens only)",
        transfers: relevant.map((r) => ({ at: r.at, direction: r.direction, amount: r.amount, symbol: r.symbol, counterparty: r.direction === "in" ? r.from : r.to, tx: r.txHash })),
      };
    } catch {
      // Optional context; the alert works without it.
    }
  }

  return out;
}

export async function listAlerts(env: AppEnv, user: UserRow) {
  // Active alerts, plus ones the service paused by itself (so the agent can see why).
  const rows = await env.DB.prepare("SELECT * FROM alerts WHERE user_id = ? AND (active = 1 OR paused_reason IS NOT NULL) ORDER BY created_at DESC LIMIT 50")
    .bind(user.id)
    .all<AlertRow>();
  return rows.results.map((a) => ({
    id: a.id,
    status: a.active ? "active" : "paused",
    ...(a.paused_reason ? { paused_reason: a.paused_reason } : {}),
    summary: a.summary,
    filter: { ...(JSON.parse(a.filter_json) as Filter), hook_url: maskHookUrl(a.hook_url) },
    created_at: new Date(a.created_at * 1000).toISOString(),
    last_fired_at: a.last_fired_at ? new Date(a.last_fired_at * 1000).toISOString() : null,
  }));
}

export async function deleteAlert(env: AppEnv, user: UserRow, id: string): Promise<{ deleted: boolean }> {
  const res = await env.DB.prepare("UPDATE alerts SET active = 0, paused_reason = NULL WHERE id = ? AND user_id = ? AND (active = 1 OR paused_reason IS NOT NULL)")
    .bind(id, user.id)
    .run();
  if (res.meta.changes) {
    // Retries already queued for this alert stop too.
    await dropPendingDeliveries(env.DB, id, "not sent: alert deleted").run();
    await markHeliusDirty(env.DB);
  }
  return { deleted: Boolean(res.meta.changes) };
}

type EventWithDelivery = EventRow & { d_status: string | null; d_attempts: number | null; d_last_status: number | null; d_last_error: string | null; d_signed_at: number | null; d_signature: string | null };
const EVENT_SELECT =
  "SELECT e.*, d.status AS d_status, d.attempts AS d_attempts, d.last_status AS d_last_status, d.last_error AS d_last_error, d.signed_at AS d_signed_at, d.signature AS d_signature FROM events e LEFT JOIN deliveries d ON d.event_id = e.id";

/** Whether the POST got through: pending (queued or retrying), sent, or failed for good. */
function delivery(e: EventWithDelivery) {
  return e.d_status === null ? null : { status: e.d_status, attempts: e.d_attempts, last_http_status: e.d_last_status, last_error: e.d_last_error };
}

export async function recentEvents(env: AppEnv, user: UserRow, limit = 10) {
  const n = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 10;
  const rows = await env.DB.prepare(`${EVENT_SELECT} WHERE e.user_id = ? ORDER BY e.created_at DESC LIMIT ?`).bind(user.id, n).all<EventWithDelivery>();
  return rows.results.map((e) => ({
    id: e.id,
    alert_id: e.alert_id,
    at: new Date(e.created_at * 1000).toISOString(),
    status: e.status,
    reason: e.reason,
    message: e.message,
    // What was (or, for a suppressed event, would have been) POSTed, minus the chat text above.
    data: (({ content: _c, text: _t, ...rest }) => rest)(JSON.parse(e.payload_json) as Record<string, unknown>),
    delivery: delivery(e),
  }));
}

/**
 * One event with the exact body that was POSTed and the timestamp and signature of the last attempt,
 * so the receiver's side can be checked: HMAC_SHA256(signing_secret, `${signed_at}.${body}`).
 */
export async function getEvent(env: AppEnv, user: UserRow, id: string) {
  const e = await env.DB.prepare(`${EVENT_SELECT} WHERE e.id = ? AND e.user_id = ?`).bind(id, user.id).first<EventWithDelivery>();
  if (!e) return null;
  return {
    id: e.id,
    alert_id: e.alert_id,
    at: new Date(e.created_at * 1000).toISOString(),
    status: e.status,
    reason: e.reason,
    body: e.payload_json,
    delivery: e.d_status === null ? null : { ...delivery(e), signed_at: e.d_signed_at, signature: e.d_signature },
  };
}
