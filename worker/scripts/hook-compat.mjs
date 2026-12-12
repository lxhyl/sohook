#!/usr/bin/env node
// Posts SoHook's candidate hook bodies to real webhook URLs and prints what each one answers.
// Usage: HOOK_URLS="https://discord.com/api/webhooks/…,https://hooks.slack.com/services/…" node scripts/hook-compat.mjs
// URLs and tokens are never printed: each target shows only its kind (discord, slack, telegram, generic).
// Every request posts a visible test message to the target channel.

const SAMPLES = {
  "transfer": {
    "content": "[SoHook compatibility test] Main wallet inflow\nReceived 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM\nIgnored: Received 1,000,000 Sp4m…1111 (no CoinGecko price, likely spam)\nhttps://solscan.io/tx/4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6\nData provided by CoinGecko",
    "text": "[SoHook compatibility test] Main wallet inflow\nReceived 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM\nIgnored: Received 1,000,000 Sp4m…1111 (no CoinGecko price, likely spam)\nhttps://solscan.io/tx/4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6\nData provided by CoinGecko",
    "event_id": "4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6:al_a2nin66vqi9i",
    "alert_id": "al_a2nin66vqi9i",
    "label": "Main wallet inflow",
    "type": "wallet_transfer",
    "chain": "solana",
    "wallet": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
    "signature": "4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6",
    "time": "2025-12-11T07:30:00.000Z",
    "transfers": [
      {
        "direction": "in",
        "from": "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
        "to": "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
        "symbol": "USDC",
        "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        "amount": 1250.5,
        "usd": 1250.75,
        "risk": {
          "gt_score": 99.1,
          "honeypot": "no",
          "mint_authority": true,
          "freeze_authority": true
        }
      }
    ],
    "ignored": [
      {
        "symbol": "Sp4m…1111",
        "mint": "Sp4mTokenMint1111111111111111111111111111111",
        "amount": 1000000,
        "reason": "no CoinGecko price, likely spam"
      }
    ],
    "explorer": "https://solscan.io/tx/4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6"
  },
  "price": {
    "content": "[SoHook compatibility test] SOL pump\nSOL up 25.4% in 1h (alert at +20%)\nPrice $142.50, pool SOL / USDC\nhttps://www.geckoterminal.com/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE\nData provided by CoinGecko",
    "text": "[SoHook compatibility test] SOL pump\nSOL up 25.4% in 1h (alert at +20%)\nPrice $142.50, pool SOL / USDC\nhttps://www.geckoterminal.com/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE\nData provided by CoinGecko",
    "event_id": "al_mpv79ikhivxr:1965437",
    "alert_id": "al_mpv79ikhivxr",
    "label": "SOL pump",
    "type": "price_move",
    "chain": "solana",
    "symbol": "SOL",
    "mint": "So11111111111111111111111111111111111111112",
    "window": "1h",
    "change_pct": 25.4,
    "threshold_pct": 20,
    "direction": "up",
    "price_usd": 142.5,
    "pool": {
      "name": "SOL / USDC",
      "address": "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"
    },
    "time": "2025-12-11T07:30:00.000Z",
    "explorer": "https://www.geckoterminal.com/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"
  }
};

const urls = (process.env.HOOK_URLS ?? process.env.HOOK_URL ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (urls.length === 0) {
  console.error("Set HOOK_URLS (comma-separated) or HOOK_URL.");
  process.exit(2);
}

function kind(u) {
  const { hostname, pathname } = new URL(u);
  if (/(^|\.)discord(app)?\.com$/.test(hostname) && pathname.includes("/webhooks/")) return "discord";
  if (hostname === "hooks.slack.com") return "slack";
  if (hostname === "api.telegram.org") return "telegram";
  return "generic";
}

// The bodies to try, from what SoHook will send to "does the plain minimum work at all".
const CANDIDATES = [
  ["A wallet_transfer (full SoHook body)", SAMPLES.transfer],
  ["B price_move (full SoHook body)", SAMPLES.price],
  ["C content only", { content: SAMPLES.price.content }],
  ["D text only", { text: SAMPLES.price.text }],
];

function redact(s, u) {
  const url = new URL(u);
  let out = s;
  for (const part of [...url.pathname.split("/"), ...url.searchParams.values()]) if (part.length >= 6) out = out.split(part).join("<redacted>");
  return out.replace(/\s+/g, " ").slice(0, 300);
}

const seen = {};
for (const u of urls) {
  const k = kind(u);
  seen[k] = (seen[k] ?? 0) + 1;
  const name = `${k}#${seen[k]}`;
  for (const [label, body] of CANDIDATES) {
    let line;
    try {
      const res = await fetch(u, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "SoHook/0.1 (+https://sohook.ozlab.xyz)", "x-sohook-event-id": "compat-test" },
        body: JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      line = `HTTP ${res.status}  ${redact(text, u) || "(empty body)"}`;
    } catch (e) {
      line = `error: ${redact(String(e?.message ?? e), u)}`;
    }
    console.log(`${name.padEnd(11)} ${label.padEnd(36)} ${line}`);
    await new Promise((r) => setTimeout(r, 1500)); // stay under chat webhook rate limits
  }
}
