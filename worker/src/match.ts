import type { AppEnv } from "./env";
import { CoinGecko, coingecko, type TokenInfo } from "./coingecko";
import { activeAlertsForAddresses, alertFilter, markHeliusDirty, type AlertRow } from "./db";
import type { WalletTransfer } from "./filter";
import { parseEnhanced, type Transfer } from "./helius";
import { recordEvents, type NewEvent } from "./events";
import { cleanName, transferBody } from "./render";
import { isVerifiedPriceMint, knownSymbol, NATIVE_SOL, priceMint, WSOL_MINT } from "./tokens";
import { nowSec, shortAddr } from "./util";

const DUST_USD = 0.01;
// Token-info lookups per push. Spam airdrops can carry dozens of mints; Workers Free allows 50 subrequests.
const MAX_INFO_LOOKUPS = 8;

interface Verdict {
  t: Transfer;
  usd: number | null;
  info: TokenInfo | null;
  symbol: string;
  ignored?: string;
}

/**
 * USD prices for price mints (see priceMint). failed means CoinGecko couldn't be reached, and a failed
 * lookup is not "no price": a token isn't spam just because CoinGecko was down.
 */
export async function lookUpPrices(cg: CoinGecko, mints: string[]): Promise<{ prices: Record<string, number | null>; failed: boolean }> {
  let prices: Record<string, number | null> = {};
  let failed = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      prices = await cg.tokenPrices(mints);
      failed = false;
      break;
    } catch (e) {
      failed = true;
      console.error("coingecko prices failed:", e instanceof Error ? e.message : e);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1000));
    }
  }
  // CoinGecko leaves some genuine tokens unpriced from active pools (USDC and USDT on Solana, for one).
  // For tokens in our verified table only, ask again with inactive pools included: an unknown token
  // must not pick up a stale price from a dead pool.
  const unpriced = [...new Set(mints)].filter((m) => prices[m] == null && isVerifiedPriceMint(m));
  if (!failed && unpriced.length) {
    try {
      const more = await cg.tokenPrices(unpriced, { includeInactive: true });
      for (const m of unpriced) if (more[m] != null) prices[m] = more[m];
    } catch (e) {
      console.error("coingecko prices (inactive sources) failed:", e instanceof Error ? e.message : e);
    }
  }
  return { prices, failed };
}

/**
 * Matches a Helius push against active wallet alerts. Each (transaction, alert) pair with a match
 * becomes one event: a compact body with the matched transfers, their CoinGecko values and risk flags.
 * Returns the IDs of events with a delivery queued.
 */
export async function processHeliusPayload(env: AppEnv, payload: unknown, opts: { cg?: CoinGecko; now?: number } = {}): Promise<string[]> {
  const now = opts.now ?? nowSec();
  const { txs, transfers, tokenAccounts } = parseEnhanced(payload);
  const owners = [...new Set(transfers.map((t) => t.owner))];
  const alerts = await activeAlertsForAddresses(env.DB, owners);
  if (alerts.length === 0) return [];

  // Learn token accounts that watched wallets just received, so later transfers to them arrive too.
  if (env.WATCH_TOKEN_ACCOUNTS === "true") {
    const watched = new Set(alerts.map((a) => a.address));
    const fresh = tokenAccounts.filter((t) => watched.has(t.owner));
    if (fresh.length) {
      const res = await env.DB.batch(
        fresh.map((t) =>
          env.DB.prepare("INSERT OR IGNORE INTO token_accounts (account, owner, mint, created_at) VALUES (?, ?, ?, ?)").bind(t.account, t.owner, t.mint, now),
        ),
      );
      if (res.some((r) => r.meta.changes)) await markHeliusDirty(env.DB);
    }
  }

  // Candidate transfers per (alert, transaction).
  const groups = new Map<string, { alert: AlertRow; f: WalletTransfer; txIndex: number; transfers: Transfer[] }>();
  for (const alert of alerts) {
    const f = alertFilter(alert) as WalletTransfer;
    for (const t of transfers) {
      if (t.owner !== alert.address) continue;
      if (f.direction !== "any" && t.direction !== f.direction) continue;
      if (alert.mint && t.mint !== alert.mint) continue;
      if (f.min_amount !== undefined && t.amount < f.min_amount) continue;
      const key = `${alert.id}|${t.txIndex}`;
      const g = groups.get(key) ?? { alert, f, txIndex: t.txIndex, transfers: [] };
      g.transfers.push(t);
      groups.set(key, g);
    }
  }
  if (groups.size === 0) return [];

  const all = [...groups.values()].flatMap((g) => g.transfers);
  const cg = opts.cg ?? coingecko(env);
  const { prices, failed: priceLookupFailed } = await lookUpPrices(cg, all.map((t) => priceMint(t.mint)));
  // Name and risk flags, for tokens that could be forwarded: an explicitly watched mint, or one with a
  // price. Unpriced tokens under asset "any" are dropped as likely spam, so they need no lookup.
  const explicitMints = new Set(alerts.map((a) => a.mint).filter((m): m is string => m !== null));
  const infos = new Map<string, TokenInfo | null>();
  // Not for tokens in our verified table (USDC, USDT, wSOL): their issuers hold mint and freeze
  // authority by design, so CoinGecko's flags would read as a warning they don't deserve.
  const toLookUp = [...new Set(all.map((t) => t.mint))].filter(
    (m) => m !== NATIVE_SOL && !knownSymbol(m) && (explicitMints.has(m) || (prices[priceMint(m)] ?? null) !== null),
  );
  for (const mint of toLookUp.slice(0, MAX_INFO_LOOKUPS)) infos.set(mint, await cg.tokenInfo(mint).catch(() => null));

  const events: NewEvent[] = [];
  for (const { alert, f, txIndex, transfers: ts } of groups.values()) {
    const explicit = alert.mint !== null;
    const verdicts: Verdict[] = [];
    for (const t of ts) {
      const price = prices[priceMint(t.mint)] ?? null;
      const usd = price !== null ? price * t.amount : null;
      const info = infos.get(t.mint) ?? null;
      let ignored: string | undefined;
      if (priceLookupFailed && f.min_usd !== undefined) ignored = "CoinGecko unreachable, can't check min_usd";
      else if (priceLookupFailed && !explicit && !knownSymbol(t.mint)) ignored = "CoinGecko unreachable, unknown token";
      else if (priceLookupFailed) ignored = undefined; // a known or explicitly watched token: forward without a USD value
      else if (!explicit && price === null) ignored = "no CoinGecko price, likely spam";
      else if (!explicit && info?.honeypot === "yes") ignored = "CoinGecko flags it as a honeypot";
      else if (f.min_usd !== undefined && usd === null) ignored = "no CoinGecko price, can't check min_usd";
      else if (f.min_usd !== undefined && usd !== null && usd < f.min_usd) continue; // below the user's threshold: not news
      else if (f.min_usd === undefined && f.min_amount === undefined && usd !== null && usd < DUST_USD) ignored = "dust under $0.01, likely address poisoning";
      const symbol = knownSymbol(t.mint) ?? (info?.symbol ? cleanName(info.symbol, 16) : "") ?? "";
      verdicts.push({ t, usd, info, symbol: symbol || shortAddr(t.mint), ignored });
    }
    if (verdicts.length === 0) continue;

    const matched = verdicts.filter((v) => !v.ignored);
    const ignored = verdicts.filter((v) => v.ignored);
    const tx = (txs[txIndex] ?? {}) as { signature?: string; timestamp?: number };
    const signature = ts[0]!.signature;
    const body = transferBody({
      eventId: `${signature}:${alert.id}`,
      alertId: alert.id,
      label: f.label ?? null,
      wallet: alert.address!,
      signature,
      timestamp: typeof tx.timestamp === "number" ? tx.timestamp : (ts[0]!.timestamp ?? null),
      transfers: matched.map(({ t, usd, info, symbol }) => ({
        direction: t.direction,
        from: t.direction === "in" ? t.counterparty : t.owner,
        to: t.direction === "in" ? t.owner : t.counterparty,
        symbol,
        mint: t.mint === NATIVE_SOL ? WSOL_MINT : t.mint,
        amount: t.amount,
        usd: usd === null ? null : Math.round(usd * 100) / 100,
        ...(info
          ? { risk: { gt_score: info.gtScore, honeypot: info.honeypot, mint_authority: info.mintAuthority !== null, freeze_authority: info.freezeAuthority !== null } }
          : {}),
      })),
      ignored: ignored.map(({ t, symbol, ignored: reason }) => ({ direction: t.direction, symbol, mint: t.mint, amount: t.amount, reason: reason! })),
    });
    events.push({
      id: body.event_id,
      alert,
      status: matched.length ? "forwarded" : "suppressed",
      reason: matched.length ? undefined : [...new Set(ignored.map((v) => v.ignored))].join("; "),
      message: body.text,
      payload: body as unknown as Record<string, unknown>,
      at: now,
    });
  }
  return recordEvents(env, events);
}
