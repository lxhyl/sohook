import { describe, expect, it } from "vitest";
import { parseFilter, summarize, FilterError } from "../src/filter";
import { resolveAsset, AssetError } from "../src/tokens";
import { isSolanaAddress } from "../src/util";
import { checkHookUrl, HookUrlError } from "../src/hooks";

const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const HOOK = "https://agent.example.com/hooks/sohook";

describe("filters", () => {
  it("fills defaults for a wallet filter and summarizes it", () => {
    const f = parseFilter({ type: "wallet_transfer", address: WALLET, min_usd: 1000, hook_url: HOOK });
    expect(f).toMatchObject({ chain: "solana", direction: "in", asset: "any", hook_url: HOOK });
    expect(summarize(f, "any")).toBe("When Solana wallet 7xKX…gAsU receives ≥ $1,000.00 of any token (USD value from CoinGecko) → POST agent.example.com/…");
  });

  it("drops explicit nulls that agents send for unused fields", () => {
    const f = parseFilter({ type: "wallet_transfer", address: WALLET, min_usd: null, window: null, hook_url: HOOK });
    expect(f.type).toBe("wallet_transfer");
  });

  it("rejects a bad address and a missing hook_url", () => {
    expect(() => parseFilter({ type: "wallet_transfer", address: "0x1234", hook_url: HOOK })).toThrow(FilterError);
    expect(() => parseFilter({ type: "wallet_transfer", address: WALLET })).toThrow(FilterError);
  });

  it("accepts only public https hook URLs", () => {
    const env = { PUBLIC_URL: "https://sohook.example.xyz" };
    expect(checkHookUrl(env, HOOK).href).toBe(HOOK);
    for (const bad of ["http://example.com/x", "https://127.0.0.1/x", "https://localhost/x", "https://intranet/x", "https://[::1]/x", "https://u:p@example.com/", "https://sohook.example.xyz/ingest/helius"]) {
      expect(() => checkHookUrl(env, bad), bad).toThrow(HookUrlError);
    }
    expect(checkHookUrl({ ...env, DEV_ALLOW_LOCAL_HOOKS: "true" }, "http://127.0.0.1:9000/hook").port).toBe("9000");
    expect(() => checkHookUrl({ ...env, ALT_HOSTNAMES: "sohook.example.xyz, sohook.pages.dev" }, "https://sohook.pages.dev/ingest/helius")).toThrow(HookUrlError);
  });

  it("summarizes a price filter", () => {
    const f = parseFilter({ type: "price_move", asset: "SOL", change_pct: 20, hook_url: "https://hooks.example.com/" });
    expect(summarize(f, "SOL")).toBe("When SOL rises 20% or more within 1h (CoinGecko onchain price) → POST hooks.example.com");
  });

  it("resolves symbols only from the known table", () => {
    expect(resolveAsset("usdc")).toEqual({ kind: "mint", mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", symbol: "USDC" });
    expect(resolveAsset("any")).toEqual({ kind: "any" });
    expect(() => resolveAsset("BONK")).toThrow(AssetError);
    expect(resolveAsset("DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")).toEqual({ kind: "mint", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263" });
  });

  it("validates base58 public keys by decoded length", () => {
    expect(isSolanaAddress(WALLET)).toBe(true);
    expect(isSolanaAddress("So11111111111111111111111111111111111111112")).toBe(true);
    expect(isSolanaAddress("0OIl111111111111111111111111111111111111")).toBe(false);
    expect(isSolanaAddress("1111")).toBe(false);
  });
});
