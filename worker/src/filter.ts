import { z } from "zod";
import { isSolanaAddress, shortAddr, fmtUsd, fmtAmount } from "./util";

const SolanaAddress = z
  .string()
  .trim()
  .refine(isSolanaAddress, "must be a Solana address (base58 that decodes to 32 bytes)");

// https only, and a hostname rather than an IP. core.ts relaxes this for local dev.
const HookUrl = z.url({ protocol: /^https?$/ }).describe("Where matching events are POSTed");
const Label = z.string().trim().min(1).max(60).optional();

export const WalletTransferFilter = z.object({
  type: z.literal("wallet_transfer"),
  chain: z.literal("solana").default("solana"),
  address: SolanaAddress,
  direction: z.enum(["in", "out", "any"]).default("in"),
  asset: z.string().trim().default("any"),
  min_usd: z.number().positive().optional(),
  min_amount: z.number().positive().optional(),
  label: Label,
  hook_url: HookUrl,
});

export const WINDOWS = { "5m": "m5", "1h": "h1", "6h": "h6", "24h": "h24" } as const;
export const WINDOW_SECONDS = { "5m": 300, "1h": 3600, "6h": 21600, "24h": 86400 } as const;

export const PriceMoveFilter = z.object({
  type: z.literal("price_move"),
  chain: z.literal("solana").default("solana"),
  asset: z.string().trim().min(1),
  window: z.enum(["5m", "1h", "6h", "24h"]).default("1h"),
  change_pct: z.number().positive().max(100000),
  direction: z.enum(["up", "down", "any"]).default("up"),
  label: Label,
  hook_url: HookUrl,
});

export const Filter = z.discriminatedUnion("type", [WalletTransferFilter, PriceMoveFilter]);
export type Filter = z.infer<typeof Filter>;
export type WalletTransfer = z.infer<typeof WalletTransferFilter>;
export type PriceMove = z.infer<typeof PriceMoveFilter>;

/**
 * The flat shape agents see as the tool's input schema. One flat object is easier for a
 * model to fill than a union; parseFilter() applies the per-type rules.
 */
export const FilterInput = {
  type: z.enum(["wallet_transfer", "price_move"]).describe(
    "wallet_transfer: a Solana wallet sends or receives tokens. price_move: a token's price changes by change_pct within window.",
  ),
  address: z.string().optional().describe("wallet_transfer: the Solana wallet to watch"),
  direction: z
    .enum(["in", "out", "any", "up", "down"])
    .optional()
    .describe("wallet_transfer: in (default) | out | any. price_move: up (default) | down | any"),
  asset: z
    .string()
    .optional()
    .describe('"any" (default for wallet_transfer), SOL, USDC, USDT, or a token mint address. Other symbols are rejected on purpose.'),
  min_usd: z.number().optional().describe("wallet_transfer: only transfers worth at least this many USD, priced by CoinGecko"),
  min_amount: z.number().optional().describe("wallet_transfer: only transfers of at least this many tokens"),
  window: z.enum(["5m", "1h", "6h", "24h"]).optional().describe("price_move: the change window (default 1h)"),
  change_pct: z.number().optional().describe("price_move: trigger at this percentage change, e.g. 20"),
  label: z.string().optional().describe("A short name carried in each event, e.g. 'Main wallet inflow'"),
  hook_url: z
    .string()
    .describe("Required. HTTPS URL that receives each matching event as a signed JSON POST. The body has content and text (a plain-text message), so a Discord or Slack webhook URL works as is."),
};

export class FilterError extends Error {}

export function parseFilter(input: unknown): Filter {
  const raw = { ...(input as Record<string, unknown>) };
  // Agents sometimes send explicit nulls for fields they mean to leave out.
  for (const k of Object.keys(raw)) if (raw[k] === null) delete raw[k];
  const parsed = Filter.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "filter"}: ${i.message}`).join("; ");
    throw new FilterError(msg);
  }
  return parsed.data;
}

function hookLabel(url: string): string {
  // Host only: chat webhook URLs (Discord, Slack, Telegram) carry their token in the path or query.
  const u = new URL(url);
  return u.host + (u.pathname.length > 1 || u.search ? "/…" : "");
}

export function summarize(f: Filter, assetLabel: string): string {
  if (f.type === "wallet_transfer") {
    const verb = { in: "receives", out: "sends", any: "sends or receives" }[f.direction];
    const amount = [
      f.min_usd !== undefined ? `≥ ${fmtUsd(f.min_usd)}` : null,
      f.min_amount !== undefined ? `≥ ${fmtAmount(f.min_amount)} tokens` : null,
    ].filter(Boolean);
    const what = assetLabel === "any" ? "any token" : assetLabel;
    const priced = f.min_usd !== undefined ? " (USD value from CoinGecko)" : "";
    return `When Solana wallet ${shortAddr(f.address)} ${verb} ${amount.length ? amount.join(", ") + " of " : ""}${what}${priced} → POST ${hookLabel(f.hook_url)}`;
  }
  const verb = { up: "rises", down: "falls", any: "moves" }[f.direction];
  return `When ${assetLabel} ${verb} ${f.direction === "any" ? "±" : ""}${f.change_pct}% or more within ${f.window} (CoinGecko onchain price) → POST ${hookLabel(f.hook_url)}`;
}
