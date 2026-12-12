import { describe, expect, it } from "vitest";
import { CoinGecko } from "../src/coingecko";
import wsolPools from "./fixtures/coingecko-wsol-pools.json";

// Recorded from /onchain/networks/solana/tokens/<wSOL>/pools on 2026-12-11: the first three pools
// are "MONERO / SOL" with SOL as the quote token and billions in reported reserve.
describe("CoinGecko.pricePool", () => {
  it("picks a pool where the token is the base, quoted in a stablecoin, by volume", async () => {
    const fetcher = (async () => new Response(JSON.stringify(wsolPools), { status: 200 })) as unknown as typeof fetch;
    const cg = new CoinGecko("https://pro-api.coingecko.com/api/v3", "k", fetcher);
    const pool = await cg.pricePool("So11111111111111111111111111111111111111112");
    expect(pool?.name).toBe("SOL / USDC");
    expect(pool?.symbol).toBe("SOL");
    const best = wsolPools.data.filter((p) => p.attributes.name === "SOL / USDC").sort((a, b) => Number(b.attributes.volume_usd.h24) - Number(a.attributes.volume_usd.h24))[0]!;
    expect(pool?.address).toBe(best.attributes.address);
  });

  it("returns null when no pool has the token as its base", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ data: wsolPools.data.slice(0, 3) }), { status: 200 })) as unknown as typeof fetch;
    const cg = new CoinGecko("https://second.example/api/v3", "k", fetcher); // another base: the cache is keyed by URL
    expect(await cg.pricePool("So11111111111111111111111111111111111111112")).toBeNull();
  });
});
