import { describe, expect, it } from "vitest";
import { CoinGecko } from "../src/coingecko";
import { lookUpPrices } from "../src/match";
import { WSOL_MINT } from "../src/tokens";

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const SPAM = "Sp4mTokenMint11111111111111111111111111111";

describe("lookUpPrices", () => {
  it("prices USDC and USDT from inactive pools, but never an unknown token that way", async () => {
    const calls: { mints: string[]; inactive: boolean }[] = [];
    // As CoinGecko answers today: SOL has an active price, USDC and USDT only count with inactive pools,
    // and a dead spam token would get a stale price that way too.
    const cg = {
      tokenPrices: async (mints: string[], opts: { includeInactive?: boolean } = {}) => {
        calls.push({ mints, inactive: Boolean(opts.includeInactive) });
        const inactive: Record<string, number> = { [USDC]: 1.0017, [USDT]: 0.9998, [SPAM]: 9 };
        return Object.fromEntries(mints.map((m) => [m, m === WSOL_MINT ? 140 : opts.includeInactive ? (inactive[m] ?? null) : null]));
      },
    } as unknown as CoinGecko;

    const { prices, failed } = await lookUpPrices(cg, [USDC, SPAM, WSOL_MINT, USDT, USDC]);
    expect(failed).toBe(false);
    expect(calls).toEqual([
      { mints: [USDC, SPAM, WSOL_MINT, USDT, USDC], inactive: false },
      { mints: [USDC, USDT], inactive: true },
    ]);
    expect(prices[USDC]).toBe(1.0017);
    expect(prices[USDT]).toBe(0.9998);
    expect(prices[WSOL_MINT]).toBe(140);
    expect(prices[SPAM]).toBeNull();
  });

  it("asks only once when every verified token already has a price", async () => {
    let calls = 0;
    const cg = {
      tokenPrices: async (mints: string[]) => (calls++, Object.fromEntries(mints.map((m) => [m, m === SPAM ? null : 1]))),
    } as unknown as CoinGecko;
    const { prices } = await lookUpPrices(cg, [USDC, SPAM]);
    expect(calls).toBe(1);
    expect(prices).toEqual({ [USDC]: 1, [SPAM]: null });
  });

  it("keeps the first prices when the inactive-pool lookup fails", async () => {
    const cg = {
      tokenPrices: async (mints: string[], opts: { includeInactive?: boolean } = {}) => {
        if (opts.includeInactive) throw new Error("CoinGecko 500");
        return Object.fromEntries(mints.map((m) => [m, m === WSOL_MINT ? 140 : null]));
      },
    } as unknown as CoinGecko;
    const { prices, failed } = await lookUpPrices(cg, [USDC, WSOL_MINT]);
    expect(failed).toBe(false);
    expect(prices).toEqual({ [USDC]: null, [WSOL_MINT]: 140 });
  });
});

describe("CoinGecko.tokenPrices", () => {
  it("adds include_inactive_source only when asked", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      const inactive = new URL(url).searchParams.get("include_inactive_source") === "true";
      return new Response(JSON.stringify({ data: { attributes: { token_prices: { [USDC]: inactive ? "1.0017" : null } } } }), { status: 200 });
    }) as unknown as typeof fetch;
    const cg = new CoinGecko("https://prices.example/api/v3", "k", fetcher); // its own base: the cache is keyed by URL
    expect(await cg.tokenPrices([USDC])).toEqual({ [USDC]: null });
    expect(await cg.tokenPrices([USDC], { includeInactive: true })).toEqual({ [USDC]: 1.0017 });
    expect(urls).toEqual([
      `https://prices.example/api/v3/onchain/simple/networks/solana/token_price/${USDC}`,
      `https://prices.example/api/v3/onchain/simple/networks/solana/token_price/${USDC}?include_inactive_source=true`,
    ]);
  });
});
