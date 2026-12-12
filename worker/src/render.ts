/**
 * What a hook_url receives: one compact JSON body that chat webhooks can post as is and agents can
 * parse. `content` is what Discord shows, `text` what Slack and Telegram show; both hold the same
 * plain-text message. The other fields are the facts behind it.
 */
import { ATTRIBUTION, geckoPoolUrl } from "./coingecko";
import { fmtAmount, fmtUsd, shortAddr } from "./util";

export const solscanTx = (sig: string) => `https://solscan.io/tx/${sig}`;
const MAX_MESSAGE = 1900; // Discord's content limit is 2000

/**
 * Token names and symbols are set by whoever deploys the token, and labels come from users: keep
 * only characters that can't become a ping (@everyone, <!channel>), a link or markup in a chat.
 */
export function cleanName(s: string, max: number): string {
  // Stricter, for token symbols and pool names: no dots either, so "evil.com" can't become a link.
  return s.replace(/[^\p{L}\p{N} $+\-\/]/gu, "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function cleanText(s: string, max: number): string {
  return s
    .replace(/[^\p{L}\p{N} .,:!?$%+#'"\-–/]/gu, "")
    .replace(/https?:|www\./gi, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export interface TransferFact {
  direction: "in" | "out";
  from: string | null;
  to: string | null;
  symbol: string;
  mint: string;
  amount: number;
  usd: number | null;
  risk?: { gt_score: number | null; honeypot: "yes" | "no" | "unknown"; mint_authority: boolean; freeze_authority: boolean };
}

export interface IgnoredFact {
  symbol: string;
  mint: string;
  amount: number;
  reason: string;
}

export interface TransferBody {
  content: string;
  text: string;
  event_id: string;
  alert_id: string;
  label: string | null;
  type: "wallet_transfer";
  chain: "solana";
  wallet: string;
  signature: string;
  time: string | null;
  transfers: TransferFact[];
  ignored?: IgnoredFact[];
  explorer: string;
}

function transferLine(t: { direction: "in" | "out"; amount: number; symbol: string; usd?: number | null; from?: string | null; to?: string | null }): string {
  const other = t.direction === "in" ? t.from : t.to;
  const value = t.usd !== undefined && t.usd !== null ? ` (≈ ${fmtUsd(t.usd)})` : "";
  return `${t.direction === "in" ? "Received" : "Sent"} ${fmtAmount(t.amount)} ${t.symbol}${value}${other ? ` ${t.direction === "in" ? "from" : "to"} ${shortAddr(other)}` : ""}`;
}

function clip(lines: string[]): string {
  const s = lines.join("\n");
  return s.length <= MAX_MESSAGE ? s : `${s.slice(0, MAX_MESSAGE - 1)}…`;
}

export function transferBody(f: {
  eventId: string;
  alertId: string;
  label: string | null;
  wallet: string;
  signature: string;
  timestamp: number | null;
  transfers: TransferFact[];
  ignored: (IgnoredFact & { direction: "in" | "out" })[];
}): TransferBody {
  const label = f.label ? cleanText(f.label, 80) : null;
  const lines = [label ?? `Wallet ${shortAddr(f.wallet)}`];
  for (const t of f.transfers.slice(0, 8)) lines.push(transferLine(t));
  if (f.transfers.length > 8) lines.push(`+${f.transfers.length - 8} more transfers`);
  for (const t of f.ignored.slice(0, 2)) lines.push(`Ignored: ${transferLine(t)} (${t.reason})`);
  if (f.ignored.length > 2) lines.push(`Ignored ${f.ignored.length - 2} more`);
  lines.push(solscanTx(f.signature), ATTRIBUTION);
  const message = clip(lines);
  return {
    content: message,
    text: message,
    event_id: f.eventId,
    alert_id: f.alertId,
    label,
    type: "wallet_transfer",
    chain: "solana",
    wallet: f.wallet,
    signature: f.signature,
    time: f.timestamp ? new Date(f.timestamp * 1000).toISOString() : null,
    transfers: f.transfers,
    ...(f.ignored.length ? { ignored: f.ignored.slice(0, 5).map(({ direction: _d, ...i }) => i) } : {}),
    explorer: solscanTx(f.signature),
  };
}

// One decimal hides small moves ("0.2%" for 0.16%), which matter when a threshold is under 1%.
const pct = (n: number) => n.toFixed(n < 1 ? 2 : 1);

export interface PriceBody {
  content: string;
  text: string;
  event_id: string;
  alert_id: string;
  label: string | null;
  type: "price_move";
  chain: "solana";
  symbol: string;
  mint: string;
  window: string;
  change_pct: number;
  threshold_pct: number;
  direction: "up" | "down" | "any";
  price_usd: number | null;
  pool: { name: string | null; address: string };
  time: string;
  explorer: string;
}

export function priceBody(f: {
  eventId: string;
  alertId: string;
  label: string | null;
  symbol: string;
  mint: string;
  window: string;
  changePct: number;
  thresholdPct: number;
  direction: "up" | "down" | "any";
  priceUsd: number | null;
  poolName: string | null;
  pool: string;
  at: number;
}): PriceBody {
  const label = f.label ? cleanText(f.label, 80) : null;
  const symbol = cleanName(f.symbol, 16) || shortAddr(f.mint);
  const poolName = f.poolName ? cleanName(f.poolName, 40) : null;
  const rule = `${f.direction === "down" ? "-" : f.direction === "any" ? "±" : "+"}${f.thresholdPct}%`;
  const message = clip(
    [
      label ?? `${symbol} price alert`,
      `${symbol} ${f.changePct >= 0 ? "up" : "down"} ${pct(Math.abs(f.changePct))}% in ${f.window} (alert at ${rule})`,
      f.priceUsd !== null ? `Price ${fmtUsd(f.priceUsd)}${poolName ? `, pool ${poolName}` : ""}` : null,
      geckoPoolUrl(f.pool),
      ATTRIBUTION,
    ].filter((l): l is string => l !== null),
  );
  return {
    content: message,
    text: message,
    event_id: f.eventId,
    alert_id: f.alertId,
    label,
    type: "price_move",
    chain: "solana",
    symbol,
    mint: f.mint,
    window: f.window,
    change_pct: Math.round(f.changePct * 100) / 100,
    threshold_pct: f.thresholdPct,
    direction: f.direction,
    price_usd: f.priceUsd,
    pool: { name: poolName, address: f.pool },
    time: new Date(f.at * 1000).toISOString(),
    explorer: geckoPoolUrl(f.pool),
  };
}
