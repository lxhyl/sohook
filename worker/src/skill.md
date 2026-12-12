---
name: sohook-onchain-alerts
description: Create Solana on-chain alerts (wallet transfers, price moves) that POST each matching event to a hook URL. Use when the user asks to be told when a wallet receives or sends tokens, or when a token's price moves.
---

# SoHook: on-chain alerts for agents

Base URL: {{BASE}}

## 1. Get a key (once)

```
curl -X POST {{BASE}}/v1/keys
```
Returns `api_key` (send it as `Authorization: Bearer sohook_…`; shown once, so keep it) and `signing_secret` (verifies the POSTs you receive; every created alert returns it again).
MCP (streamable HTTP): `{{BASE}}/mcp` with the same header. Tools: create_alert, list_alerts, delete_alert, recent_events.

## 2. Turn the request into a filter

Every filter needs `hook_url`: a public https URL you control. Matching events are POSTed there.

Wallet activity:
```json
{"type":"wallet_transfer","address":"<solana wallet>","direction":"in","asset":"any","min_usd":1000,"label":"Main wallet inflow","hook_url":"https://…"}
```
- `direction`: `in` (default), `out`, `any`
- `asset`: `any` (default), `SOL`, `USDC`, `USDT`, or a token mint address. Other symbols are rejected so a fake token can't match.
- `min_usd`: USD value from CoinGecko's onchain prices. `min_amount`: token units.
- With `asset: "any"`, tokens CoinGecko can't price, honeypots and dust are not forwarded (see recent events for why).

Price moves:
```json
{"type":"price_move","asset":"<SOL or a token mint>","window":"1h","change_pct":20,"direction":"up","hook_url":"https://…"}
```
- `asset`: SOL or a token's mint address. The price comes from the token's busiest CoinGecko pool where it is the base token; stablecoins such as USDC are only ever quoted, so their moves can't be watched.
- `window`: `5m`, `1h` (default), `6h`, `24h`; `direction`: `up` (default), `down`, `any`

## 3. Calls

- Create: `POST {{BASE}}/v1/alerts` with the filter as the body → `{"id","summary","filter","signing"}`. **Read `summary` back to the user to confirm.** A wallet alert also returns `recent_activity`: up to 3 matching transfers from the last 7 days that CoinGecko shows for that wallet, to sanity-check the filter.
- List: `GET {{BASE}}/v1/alerts` (active, plus any the service paused, with the reason)
- Delete: `DELETE {{BASE}}/v1/alerts/<id>`
- What fired: `GET {{BASE}}/v1/events?limit=10` (each with `delivery`: `pending`, `sent` or `failed`, and the HTTP status your hook_url answered)
- One event: `GET {{BASE}}/v1/events/<id>` adds the exact `body` that was POSTed and the last attempt's `signed_at` and `signature`

## 4. What your hook_url receives

`POST` with `content-type: application/json`, one compact object (usually under 2,000 characters):

```json
{"content":"Main wallet inflow\nReceived 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM\nhttps://solscan.io/tx/4mXk…\nData provided by CoinGecko",
 "text":"(same as content)",
 "event_id":"4mXk…:al_a2ni…","alert_id":"al_a2ni…","label":"Main wallet inflow","type":"wallet_transfer","chain":"solana",
 "wallet":"7xKX…","signature":"4mXk…","time":"2026-12-11T07:30:00.000Z",
 "transfers":[{"direction":"in","from":"9WzD…","to":"7xKX…","symbol":"USDC","mint":"EPjF…","amount":1250.5,"usd":1250.75}],
 "ignored":[{"symbol":"Sp4m…","mint":"Sp4m…","amount":1000000,"reason":"no CoinGecko price, likely spam"}],
 "explorer":"https://solscan.io/tx/4mXk…"}
```
A transfer of any token other than USDC, USDT or SOL also carries `risk` from CoinGecko: `{"gt_score","honeypot","mint_authority","freeze_authority"}`.

price_move has `symbol`, `mint`, `window`, `change_pct`, `threshold_pct`, `direction`, `price_usd`, `pool` and a GeckoTerminal `explorer` link instead.

`content` (Discord) and `text` (Slack, Telegram) carry the same message, so a chat webhook URL works as hook_url directly.

Headers: `x-sohook-event-id`, `x-sohook-timestamp`, `x-sohook-signature: sha256=<hex HMAC-SHA256 of "${timestamp}.${raw body}" with signing_secret>`.
Verify the signature, then deduplicate on the event id: failed deliveries are retried (30 s, 2 min, 10 min, 1 h, 6 h).
Answer `410 Gone` to turn the alert off. An alert also pauses itself after 3 deliveries fail for good in a day, or after 60 events in an hour.

Data provided by CoinGecko.
