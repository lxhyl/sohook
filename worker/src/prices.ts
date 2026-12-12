import type { AppEnv } from "./env";
import { CoinGecko, coingecko } from "./coingecko";
import { alertFilter, type AlertRow } from "./db";
import { recordEvents, type NewEvent } from "./events";
import { WINDOWS, WINDOW_SECONDS, type PriceMove } from "./filter";
import { priceBody } from "./render";
import { priceMint } from "./tokens";
import { nowSec } from "./util";

/**
 * Checks every active price_move alert against CoinGecko's pool data, one call per 50 pools.
 * A hit sends a compact body: the move, the threshold, the price and the pool.
 * After firing, an alert stays quiet for one window length (at least 15 minutes).
 */
export async function checkPriceAlerts(env: AppEnv, opts: { cg?: CoinGecko; now?: number } = {}): Promise<string[]> {
  const now = opts.now ?? nowSec();
  const alerts = (await env.DB.prepare("SELECT * FROM alerts WHERE active = 1 AND type = 'price_move' AND pool IS NOT NULL").all<AlertRow>()).results;
  if (alerts.length === 0) return [];
  const cg = opts.cg ?? coingecko(env);
  const pools = await cg.pools(alerts.map((a) => a.pool!));

  const events: NewEvent[] = [];
  for (const alert of alerts) {
    const f = alertFilter(alert) as PriceMove;
    const cooldown = Math.max(WINDOW_SECONDS[f.window], 900);
    if (alert.last_fired_at && now - alert.last_fired_at < cooldown) continue;
    const pool = pools.get(alert.pool!);
    const pct = pool?.change[WINDOWS[f.window]];
    if (!pool || pct === null || pct === undefined) continue;
    const hit = f.direction === "up" ? pct >= f.change_pct : f.direction === "down" ? pct <= -f.change_pct : Math.abs(pct) >= f.change_pct;
    if (!hit) continue;

    const eventId = `${alert.id}:${Math.floor(now / cooldown)}`;
    const body = priceBody({
      eventId,
      alertId: alert.id,
      label: f.label ?? null,
      symbol: alert.asset_symbol ?? f.asset,
      mint: priceMint(alert.mint!),
      window: f.window,
      changePct: pct,
      thresholdPct: f.change_pct,
      direction: f.direction,
      priceUsd: pool.baseTokenPriceUsd,
      poolName: pool.name,
      pool: alert.pool!,
      at: now,
    });
    events.push({ id: eventId, alert, status: "forwarded", message: body.text, at: now, payload: body as unknown as Record<string, unknown> });
  }
  return recordEvents(env, events);
}
