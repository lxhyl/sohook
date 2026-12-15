/**
 * The CoinGecko onchain endpoints this service uses:
 * - simple/networks/solana/token_price: USD value of a transfer
 * - networks/solana/tokens/{mint}/info: name, GT score, honeypot flag, authorities
 * - networks/solana/tokens/{mint}?include=top_pools: the pool a price_move alert reads
 * - networks/solana/pools/multi/{pools}: price change per window, 50 pools per call
 * - networks/solana/wallets/{wallet}/transfers: a wallet's recent transfers (Analyst plan)
 */

export interface TokenInfo {
  mint: string;
  name: string | null;
  symbol: string | null;
  imageUrl: string | null;
  gtScore: number | null;
  honeypot: "yes" | "no" | "unknown";
  mintAuthority: string | null;
  freezeAuthority: string | null;
}

export interface PoolStats {
  address: string;
  name: string | null;
  baseTokenMint: string | null;
  baseTokenPriceUsd: number | null;
  change: Record<string, number | null>;
}

export interface WalletTransferRow {
  txHash: string;
  direction: string;
  tokenAddress: string;
  amount: number | null;
  symbol: string | null;
  from: string;
  to: string;
  at: string;
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const stripNet = (id: unknown): string | null => (typeof id === "string" ? id.replace(/^solana_/, "") : null);

function honeypot(v: unknown): TokenInfo["honeypot"] {
  const s = String(v).toLowerCase();
  if (s === "true" || s === "yes") return "yes";
  if (s === "false" || s === "no") return "no";
  return "unknown";
}

// Per-isolate cache: enough to stop a burst of transfers of one token from costing one call each.
const cache = new Map<string, { at: number; value: unknown }>();

export class CoinGeckoError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class CoinGecko {
  constructor(
    private readonly base: string,
    private readonly key: string | undefined,
    // Wrapped: calling a stored `fetch` as a method throws "Illegal invocation" in Workers.
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private headers(): Record<string, string> {
    const h: Record<string, string> = { accept: "application/json" };
    if (this.key) h[this.base.includes("pro-api") ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = this.key;
    return h;
  }

  /** GET with a short cache. Returns null on 404. */
  async get<T>(path: string, params: Record<string, string> = {}, ttlMs = 60_000): Promise<T | null> {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const hit = cache.get(url.href);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as T;
    const res = await this.fetcher(url.href, { headers: this.headers() });
    if (res.status === 404) return null;
    if (!res.ok) throw new CoinGeckoError(`CoinGecko ${res.status} on ${path}`, res.status);
    const value = (await res.json()) as T;
    cache.set(url.href, { at: Date.now(), value });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return value;
  }

  /**
   * Onchain USD prices. includeInactive also prices from pools CoinGecko marks inactive: on Solana that is
   * the only way USDC and USDT get a price, but it would also give dead spam tokens one, so use it only
   * for tokens already known to be genuine.
   */
  async tokenPrices(mints: string[], opts: { includeInactive?: boolean } = {}): Promise<Record<string, number | null>> {
    const out: Record<string, number | null> = {};
    const unique = [...new Set(mints)];
    for (let i = 0; i < unique.length; i += 30) {
      const chunk = unique.slice(i, i + 30);
      const body = await this.get<{ data?: { attributes?: { token_prices?: Record<string, string | null> } } }>(
        `/onchain/simple/networks/solana/token_price/${chunk.join(",")}`,
        opts.includeInactive ? { include_inactive_source: "true" } : {},
      );
      const prices = body?.data?.attributes?.token_prices ?? {};
      for (const m of chunk) out[m] = num(prices[m] ?? prices[m.toLowerCase()]);
    }
    return out;
  }

  async tokenInfo(mint: string): Promise<TokenInfo | null> {
    const body = await this.get<{ data?: { attributes?: Record<string, unknown> } }>(
      `/onchain/networks/solana/tokens/${mint}/info`,
      {},
      10 * 60_000,
    );
    const a = body?.data?.attributes;
    if (!a) return null;
    return {
      mint,
      name: str(a.name),
      symbol: str(a.symbol),
      imageUrl: str(a.image_url),
      gtScore: num(a.gt_score),
      honeypot: honeypot(a.is_honeypot),
      mintAuthority: str(a.mint_authority),
      freezeAuthority: str(a.freeze_authority),
    };
  }

  /**
   * The pool a price_move alert should read for this token: one where it is the base token (the
   * pool's price change is the base token's), preferably quoted in USDC or USDT, with the most
   * 24h volume. Not by reserve: spoofed pools report billions in reserve with no real trading.
   */
  async pricePool(mint: string): Promise<{ address: string; name: string | null; symbol: string | null } | null> {
    const body = await this.get<{
      data?: { attributes?: { address?: string; name?: string; volume_usd?: { h24?: unknown } }; relationships?: { base_token?: { data?: { id: string } }; quote_token?: { data?: { id: string } } } }[];
    }>(`/onchain/networks/solana/tokens/${mint}/pools`, {}, 10 * 60_000);
    const stables = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]);
    const candidates = (body?.data ?? [])
      .filter((p) => stripNet(p.relationships?.base_token?.data?.id) === mint && p.attributes?.address)
      .map((p) => ({
        address: p.attributes!.address!,
        name: str(p.attributes?.name),
        stable: stables.has(stripNet(p.relationships?.quote_token?.data?.id) ?? ""),
        volume: num(p.attributes?.volume_usd?.h24) ?? 0,
      }))
      .sort((a, b) => Number(b.stable) - Number(a.stable) || b.volume - a.volume);
    const best = candidates[0];
    if (!best) return null;
    return { address: best.address, name: best.name, symbol: best.name?.split(" / ")[0]?.trim() || null };
  }

  async pools(addresses: string[]): Promise<Map<string, PoolStats>> {
    const out = new Map<string, PoolStats>();
    const unique = [...new Set(addresses)];
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const body = await this.get<{
        data?: { attributes?: Record<string, unknown>; relationships?: { base_token?: { data?: { id: string } } } }[];
      }>(`/onchain/networks/solana/pools/multi/${chunk.join(",")}`, {}, 30_000);
      for (const p of body?.data ?? []) {
        const a = p.attributes ?? {};
        const address = str(a.address);
        if (!address) continue;
        const pc = (a.price_change_percentage ?? {}) as Record<string, unknown>;
        out.set(address, {
          address,
          name: str(a.name),
          baseTokenMint: stripNet(p.relationships?.base_token?.data?.id),
          baseTokenPriceUsd: num(a.base_token_price_usd),
          change: Object.fromEntries(Object.entries(pc).map(([k, v]) => [k, num(v)])),
        });
      }
    }
    return out;
  }

  async walletTransfers(wallet: string): Promise<WalletTransferRow[]> {
    const body = await this.get<{ data?: { attributes?: Record<string, unknown> }[] }>(
      `/onchain/networks/solana/wallets/${wallet}/transfers`,
      {},
      60_000,
    );
    return (body?.data ?? []).map((d) => {
      const a = d.attributes ?? {};
      return {
        txHash: String(a.tx_hash ?? ""),
        direction: String(a.direction ?? ""),
        tokenAddress: String(a.token_address ?? ""),
        amount: num(a.amount),
        symbol: str(a.symbol),
        from: String(a.from_address ?? ""),
        to: String(a.to_address ?? ""),
        at: String(a.block_timestamp ?? ""),
      };
    });
  }
}

export function coingecko(env: { COINGECKO_BASE: string; COINGECKO_API_KEY?: string }): CoinGecko {
  return new CoinGecko(env.COINGECKO_BASE, env.COINGECKO_API_KEY);
}

export const ATTRIBUTION = "Data provided by CoinGecko";
export const geckoTokenUrl = (mint: string) => `https://www.geckoterminal.com/solana/tokens/${mint}`;
export const geckoPoolUrl = (pool: string) => `https://www.geckoterminal.com/solana/pools/${pool}`;
