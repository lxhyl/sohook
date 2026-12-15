import { isSolanaAddress } from "./util";

/** Native SOL is priced through wrapped SOL's mint. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const NATIVE_SOL = "SOL";

/**
 * Symbols resolve only through this table, never through a token's self-reported name,
 * so a fake "USDC" mint can't satisfy a filter that says "USDC".
 */
export const KNOWN_TOKENS: Record<string, { mint: string; decimals: number; name: string }> = {
  SOL: { mint: NATIVE_SOL, decimals: 9, name: "Solana" },
  WSOL: { mint: WSOL_MINT, decimals: 9, name: "Wrapped SOL" },
  USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, name: "USD Coin" },
  USDT: { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", decimals: 6, name: "Tether USD" },
};

export type AssetRef =
  | { kind: "any" }
  | { kind: "mint"; mint: string; symbol?: string };

export class AssetError extends Error {}

export function resolveAsset(asset: string): AssetRef {
  const a = asset.trim();
  if (a === "" || a.toLowerCase() === "any") return { kind: "any" };
  const known = KNOWN_TOKENS[a.toUpperCase()];
  if (known) return { kind: "mint", mint: known.mint, symbol: a.toUpperCase() };
  if (isSolanaAddress(a)) return { kind: "mint", mint: a };
  throw new AssetError(
    `Unknown token "${a}". Symbols resolve only for ${Object.keys(KNOWN_TOKENS).join(", ")}; ` +
      `for any other token pass its mint address (CoinGecko's MCP or GeckoTerminal can look it up).`,
  );
}

/** The mint CoinGecko prices a transfer's asset under. */
export function priceMint(mint: string): string {
  return mint === NATIVE_SOL ? WSOL_MINT : mint;
}

/** Whether a price mint (see priceMint) is one of the genuine tokens in KNOWN_TOKENS. */
export function isVerifiedPriceMint(mint: string): boolean {
  return Object.values(KNOWN_TOKENS).some((t) => priceMint(t.mint) === mint);
}

export function knownSymbol(mint: string): string | undefined {
  for (const [sym, t] of Object.entries(KNOWN_TOKENS)) if (t.mint === mint && sym !== "WSOL") return sym;
  return undefined;
}
