import { NATIVE_SOL } from "./tokens";

/** One wallet's net movement of one asset in one transaction. */
export interface Transfer {
  txIndex: number; // position of the raw transaction in the payload
  signature: string;
  timestamp: number;
  owner: string;
  direction: "in" | "out";
  mint: string; // NATIVE_SOL for lamports
  amount: number;
  counterparty: string | null;
}

export interface TokenAccountSeen {
  owner: string;
  account: string;
  mint: string;
}

interface EnhancedTx {
  signature?: string;
  timestamp?: number;
  transactionError?: unknown;
  nativeTransfers?: { fromUserAccount?: string; toUserAccount?: string; amount?: number }[];
  tokenTransfers?: {
    fromUserAccount?: string;
    toUserAccount?: string;
    fromTokenAccount?: string;
    toTokenAccount?: string;
    tokenAmount?: number;
    mint?: string;
  }[];
  accountData?: {
    account?: string;
    tokenBalanceChanges?: {
      userAccount?: string;
      tokenAccount?: string;
      mint?: string;
      rawTokenAmount?: { tokenAmount?: string; decimals?: number };
    }[];
  }[];
}

function rawToNumber(raw: bigint, decimals: number): number {
  const neg = raw < 0n;
  const abs = neg ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const value = Number(abs / base) + Number(abs % base) / Number(base);
  return neg ? -value : value;
}

/**
 * Turns a Helius enhanced-webhook payload into per-wallet movements.
 * SPL amounts come from tokenBalanceChanges (exact raw amounts, keyed by owner); the
 * counterparty comes from tokenTransfers. SOL comes from nativeTransfers.
 */
export function parseEnhanced(payload: unknown): { txs: unknown[]; transfers: Transfer[]; tokenAccounts: TokenAccountSeen[] } {
  const txs = (Array.isArray(payload) ? payload : [payload]) as EnhancedTx[];
  const transfers: Transfer[] = [];
  const tokenAccounts: TokenAccountSeen[] = [];

  for (const [txIndex, tx] of txs.entries()) {
    if (!tx?.signature || tx.transactionError) continue;
    const signature = tx.signature;
    const timestamp = tx.timestamp ?? Math.floor(Date.now() / 1000);

    // SPL: net change per (owner, mint).
    const net = new Map<string, { owner: string; mint: string; raw: bigint; decimals: number }>();
    for (const acct of tx.accountData ?? []) {
      for (const c of acct.tokenBalanceChanges ?? []) {
        if (!c.userAccount || !c.mint || c.rawTokenAmount?.tokenAmount === undefined) continue;
        if (c.tokenAccount) tokenAccounts.push({ owner: c.userAccount, account: c.tokenAccount, mint: c.mint });
        const key = `${c.userAccount}|${c.mint}`;
        const prev = net.get(key) ?? { owner: c.userAccount, mint: c.mint, raw: 0n, decimals: c.rawTokenAmount.decimals ?? 0 };
        try {
          prev.raw += BigInt(c.rawTokenAmount.tokenAmount);
        } catch {
          continue;
        }
        net.set(key, prev);
      }
    }
    for (const n of net.values()) {
      if (n.raw === 0n) continue;
      const direction = n.raw > 0n ? "in" : "out";
      const tt = (tx.tokenTransfers ?? []).find((t) =>
        t.mint === n.mint && (direction === "in" ? t.toUserAccount === n.owner : t.fromUserAccount === n.owner),
      );
      transfers.push({
        txIndex,
        signature,
        timestamp,
        owner: n.owner,
        direction,
        mint: n.mint,
        amount: Math.abs(rawToNumber(n.raw, n.decimals)),
        counterparty: (direction === "in" ? tt?.fromUserAccount : tt?.toUserAccount) ?? null,
      });
    }

    // Payloads without balance changes: fall back to tokenTransfers' UI amounts.
    if (net.size === 0) {
      for (const t of tx.tokenTransfers ?? []) {
        if (!t.mint || !t.tokenAmount) continue;
        if (t.toUserAccount)
          transfers.push({ txIndex, signature, timestamp, owner: t.toUserAccount, direction: "in", mint: t.mint, amount: t.tokenAmount, counterparty: t.fromUserAccount ?? null });
        if (t.fromUserAccount)
          transfers.push({ txIndex, signature, timestamp, owner: t.fromUserAccount, direction: "out", mint: t.mint, amount: t.tokenAmount, counterparty: t.toUserAccount ?? null });
      }
    }

    // SOL: sum per (owner, direction); the counterparty is the largest single leg.
    const sol = new Map<string, { owner: string; direction: "in" | "out"; lamports: number; top: { who: string | null; lamports: number } }>();
    const addSol = (owner: string, direction: "in" | "out", lamports: number, who: string | null) => {
      const key = `${owner}|${direction}`;
      const prev = sol.get(key) ?? { owner, direction, lamports: 0, top: { who: null, lamports: 0 } };
      prev.lamports += lamports;
      if (lamports > prev.top.lamports) prev.top = { who, lamports };
      sol.set(key, prev);
    };
    for (const t of tx.nativeTransfers ?? []) {
      if (!t.amount || t.fromUserAccount === t.toUserAccount) continue;
      if (t.toUserAccount) addSol(t.toUserAccount, "in", t.amount, t.fromUserAccount ?? null);
      if (t.fromUserAccount) addSol(t.fromUserAccount, "out", t.amount, t.toUserAccount ?? null);
    }
    for (const s of sol.values()) {
      transfers.push({
        txIndex,
        signature,
        timestamp,
        owner: s.owner,
        direction: s.direction,
        mint: NATIVE_SOL,
        amount: s.lamports / 1e9,
        counterparty: s.top.who,
      });
    }
  }
  return { txs, transfers, tokenAccounts };
}

// ---- Webhook management (https://www.helius.dev/docs/api-reference/webhooks) ----

export interface HeliusWebhook {
  webhookID: string;
  webhookURL: string;
  webhookType: string;
  accountAddresses?: string[];
  transactionTypes?: string[];
}

export class HeliusError extends Error {}

export class Helius {
  constructor(
    private readonly base: string,
    private readonly apiKey: string,
    // Wrapped: calling a stored `fetch` as a method throws "Illegal invocation" in Workers.
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  private url(path: string): string {
    return `${this.base}${path}${path.includes("?") ? "&" : "?"}api-key=${encodeURIComponent(this.apiKey)}`;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(this.url(path), {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    // Never echo the URL: it carries the API key.
    if (!res.ok) throw new HeliusError(`Helius ${method} ${path.split("?")[0]} → ${res.status}: ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  }

  listWebhooks(): Promise<HeliusWebhook[]> {
    return this.call("GET", "/v0/webhooks");
  }

  createWebhook(config: Omit<HeliusWebhook, "webhookID"> & { authHeader: string }): Promise<HeliusWebhook> {
    return this.call("POST", "/v0/webhooks", config);
  }

  /** PUT replaces the address list: always send the full list. */
  updateWebhook(id: string, config: Omit<HeliusWebhook, "webhookID"> & { authHeader: string }): Promise<HeliusWebhook> {
    return this.call("PUT", `/v0/webhooks/${id}`, config);
  }

  deleteWebhook(id: string): Promise<null> {
    return this.call("DELETE", `/v0/webhooks/${id}`);
  }

  /** Token accounts a wallet owns, across the Token and Token-2022 programs. */
  async tokenAccountsByOwner(owner: string): Promise<{ account: string; mint: string }[]> {
    const out: { account: string; mint: string }[] = [];
    for (const programId of ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]) {
      const body = await this.call<{ result?: { value?: { pubkey: string; account?: { data?: { parsed?: { info?: { mint?: string } } } } }[] } }>(
        "POST",
        "/",
        { jsonrpc: "2.0", id: 1, method: "getTokenAccountsByOwner", params: [owner, { programId }, { encoding: "jsonParsed" }] },
      );
      for (const v of body?.result?.value ?? []) out.push({ account: v.pubkey, mint: v.account?.data?.parsed?.info?.mint ?? "" });
    }
    return out;
  }
}
