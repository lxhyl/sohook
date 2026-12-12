import { describe, expect, it } from "vitest";
import { postHook, signBody, signingSecret } from "../src/deliver";
import { cleanName, cleanText, priceBody, transferBody } from "../src/render";
import { maskHookUrl } from "../src/hooks";
import { hmacHex } from "../src/util";

const env = { SIGNING_SECRET: "test-signing" } as never;
const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SIG = "4mXk9Ytq1wP8u7d1nF5r3QpD2hJvZs6aLbC8eNoGiTyUkRwSxVq2FmPzH7jKd9LcBn3QvW5tYr1Ua8XeSgMhDp6";

export const sampleTransfer = () =>
  transferBody({
    eventId: `${SIG}:al_a2nin66vqi9i`,
    alertId: "al_a2nin66vqi9i",
    label: "Main wallet inflow",
    wallet: WALLET,
    signature: SIG,
    timestamp: 1765438200,
    transfers: [
      {
        direction: "in",
        from: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM",
        to: WALLET,
        symbol: "USDC",
        mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
        amount: 1250.5,
        usd: 1250.75,
        risk: { gt_score: 99.1, honeypot: "no", mint_authority: true, freeze_authority: true },
      },
    ],
    ignored: [{ direction: "in", symbol: "Sp4m…1111", mint: "Sp4mTokenMint1111111111111111111111111111111", amount: 1_000_000, reason: "no CoinGecko price, likely spam" }],
  });

const samplePriceInput = () => ({
    eventId: "al_mpv79ikhivxr:1965437",
    alertId: "al_mpv79ikhivxr",
    label: "SOL pump",
    symbol: "SOL",
    mint: "So11111111111111111111111111111111111111112",
    window: "1h",
    changePct: 25.4,
    thresholdPct: 20,
    direction: "up" as "up" | "down" | "any",
    priceUsd: 142.5,
    poolName: "SOL / USDC",
    pool: "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE",
    at: 1765438200,
  });
export const samplePrice = () => priceBody(samplePriceInput());

describe("hook body", () => {
  it("is one compact JSON with content (Discord) and text (Slack, Telegram)", () => {
    const b = sampleTransfer();
    expect(b.content).toBe(b.text);
    expect(b.text).toBe(
      [
        "Main wallet inflow",
        "Received 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM",
        "Ignored: Received 1,000,000 Sp4m…1111 (no CoinGecko price, likely spam)",
        `https://solscan.io/tx/${SIG}`,
        "Data provided by CoinGecko",
      ].join("\n"),
    );
    expect(b).toMatchObject({ type: "wallet_transfer", chain: "solana", wallet: WALLET, time: "2025-12-11T07:30:00.000Z" });
    expect(JSON.stringify(b).length).toBeLessThan(2000);
    expect(JSON.stringify(samplePrice()).length).toBeLessThan(2000);
    // No key that Discord, Slack or Telegram would read as something else.
    const reserved = ["username", "avatar_url", "tts", "embeds", "allowed_mentions", "components", "attachments", "flags", "poll", "blocks", "channel", "parse", "chat_id", "parse_mode", "entities", "reply_markup", "metadata"];
    for (const k of reserved) expect(Object.keys(b).concat(Object.keys(samplePrice()))).not.toContain(k);
  });

  it("cleans token names so they can't ping, link or format", () => {
    expect(cleanName("@everyone <!channel> [claim](https://evil.com) evil.com", 64)).toBe("everyone channel claimhttps//evilcom evilcom");
    expect(cleanText("Main wallet: 主钱包 *big* @here", 80)).toBe("Main wallet: 主钱包 big here");
    expect(samplePrice().text).toContain("SOL up 25.4% in 1h (alert at +20%)");
    const small = priceBody({ ...samplePriceInput(), changePct: -0.16, thresholdPct: 0.1, direction: "any", window: "5m" });
    expect(small.text).toContain("SOL down 0.16% in 5m (alert at ±0.1%)");
  });

  it("masks hook URLs that carry tokens", () => {
    expect(maskHookUrl("https://discord.com/api/webhooks/123/secret-token")).toBe("https://discord.com/…");
    expect(maskHookUrl("https://api.telegram.org/bot123:ABC/sendMessage?chat_id=1")).toBe("https://api.telegram.org/…");
    expect(maskHookUrl("https://hooks.example.com")).toBe("https://hooks.example.com");
  });
});

describe("postHook", () => {
  it("POSTs the JSON body with a verifiable signature", async () => {
    const calls: RequestInit[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      calls.push(init);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const body = JSON.stringify(sampleTransfer());
    expect(await postHook(env, "https://discord.com/api/webhooks/1/t", "e1", await signBody(env, "usr_1", body), body, fetcher)).toBe(204);
    const h = calls[0]!.headers as Record<string, string>;
    expect(calls[0]!.body).toBe(body);
    expect(h["content-type"]).toBe("application/json");
    expect(h["x-sohook-signature"]).toBe(`sha256=${await hmacHex(await signingSecret(env, "usr_1"), `${h["x-sohook-timestamp"]}.${body}`)}`);
  });
});
