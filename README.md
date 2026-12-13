# SoHook

SoHook lets an AI agent set up Solana alerts for you. You tell your agent what to watch: a wallet's transfers, or a token's price. The agent turns that into a filter and sets the alert over MCP or HTTP, with no sign-up. When it happens, SoHook sends a signed POST to your Discord, Slack or any https URL, with USD values and spam checks from CoinGecko.

Built for the Long Tail hackathon (AI Agents track), December 2026.

[sohook.ozlab.xyz](https://sohook.ozlab.xyz) · [skill.md](https://sohook.ozlab.xyz/skill.md) · [Demo video](https://www.youtube.com/watch?v=MjYw7zoW_wc) · [How CoinGecko's API is used](#how-the-coingecko-api-is-used) · [How Solana is used](#how-solana-is-used)

![sohook.ozlab.xyz: SoHook picks one transfer out of the stream and sends the notification](screenshots/site.png)

| | |
|---|---|
| ![skill.md, the page an agent reads to use SoHook](screenshots/skill-md.png) | ![The site on a phone](screenshots/mobile.png) |

## Why

An agent can look at a wallet when you ask, but it can't sit and watch one. "Tell me when this wallet gets USDC" or "ping me if BONK pumps 20% in an hour" needs something that runs all the time and knows what a real transfer is.

SoHook is that something. The agent reads one page, [skill.md](https://sohook.ozlab.xyz/skill.md), and can then create, list and delete alerts by itself. Each match arrives as one short message that a chat webhook shows as is, and as JSON your own code can use:

```
Main wallet inflow
Received 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM
https://solscan.io/tx/4mXk…
Data provided by CoinGecko
```

## Demo

[![SoHook: Solana alerts your AI agent sets up for you (demo video)](https://img.youtube.com/vi/MjYw7zoW_wc/maxresdefault.jpg)](https://www.youtube.com/watch?v=MjYw7zoW_wc)

Watch on YouTube: https://www.youtube.com/watch?v=MjYw7zoW_wc

## Use it from your agent

The quickest way: tell your agent to read `https://sohook.ozlab.xyz/skill.md`, then ask for an alert in your own words. skill.md has everything it needs: how to get a key, the filter format and what your hook receives.

### MCP

Get a key (no sign-up), then add SoHook to Claude Code or any MCP client that speaks streamable HTTP:

```sh
curl -X POST https://sohook.ozlab.xyz/v1/keys
claude mcp add --transport http sohook https://sohook.ozlab.xyz/mcp --header "Authorization: Bearer sohook_…"
```

Tools: `create_alert`, `list_alerts`, `delete_alert`, `recent_events`. Asked "when wallet 7xKX…sgAs receives USDC, POST to https://example.com/hook", Claude calls `create_alert` by itself and reads the summary back to you:

```json
{"type":"wallet_transfer","address":"7xKX…sgAs","direction":"in","asset":"USDC","hook_url":"https://example.com/hook"}
```
```
When Solana wallet 7xKX…sgAs receives USDC → POST example.com/…
```

### HTTP

```sh
KEY=sohook_…   # from POST /v1/keys
curl -X POST https://sohook.ozlab.xyz/v1/alerts -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"type":"price_move","asset":"SOL","window":"1h","change_pct":5,"direction":"down","hook_url":"https://discord.com/api/webhooks/…"}'
curl https://sohook.ozlab.xyz/v1/alerts -H "Authorization: Bearer $KEY"             # list
curl https://sohook.ozlab.xyz/v1/events?limit=10 -H "Authorization: Bearer $KEY"    # what fired, and whether it was delivered
curl -X DELETE https://sohook.ozlab.xyz/v1/alerts/al_… -H "Authorization: Bearer $KEY"
```

## What it watches

| Filter | Fields |
|---|---|
| `wallet_transfer` | `address`; `direction`: `in` (default), `out`, `any`; `asset`: `any` (default), `SOL`, `USDC`, `USDT` or a mint address; `min_usd`, `min_amount`; `label` |
| `price_move` | `asset`: `SOL` or a mint address; `window`: `5m`, `1h` (default), `6h`, `24h`; `change_pct`; `direction`: `up` (default), `down`, `any`; `label` |

Every filter has a `hook_url`. Symbols other than SOL, WSOL, USDC and USDT are refused, so a fake token named "USDC" can't match; any other token is given by its mint address.

## What your hook receives

One `POST` with `content-type: application/json`, usually under 2,000 characters. `content` (for Discord) and `text` (for Slack) carry the same message, so a chat webhook URL works as `hook_url` directly. The other fields are for code:

```json
{"content":"Main wallet inflow\nReceived 1,250.5 USDC (≈ $1,250.75) from 9WzD…AWWM\nhttps://solscan.io/tx/4mXk…\nData provided by CoinGecko",
 "text":"(same as content)",
 "event_id":"4mXk…:al_a2ni…","alert_id":"al_a2ni…","label":"Main wallet inflow","type":"wallet_transfer","chain":"solana",
 "wallet":"7xKX…","signature":"4mXk…","time":"2026-12-11T07:30:00.000Z",
 "transfers":[{"direction":"in","from":"9WzD…","to":"7xKX…","symbol":"USDC","mint":"EPjF…","amount":1250.5,"usd":1250.75}],
 "ignored":[{"symbol":"Sp4m…","mint":"Sp4m…","amount":1000000,"reason":"no CoinGecko price, likely spam"}],
 "explorer":"https://solscan.io/tx/4mXk…"}
```

A `price_move` body has `symbol`, `mint`, `window`, `change_pct`, `threshold_pct`, `direction`, `price_usd`, `pool` and a GeckoTerminal link instead.

Each POST carries `x-sohook-event-id`, `x-sohook-timestamp` and `x-sohook-signature: sha256=<hex HMAC-SHA256 of "${timestamp}.${body}">`, keyed with the `signing_secret` your key came with:

```js
const expected = "sha256=" + crypto.createHmac("sha256", signingSecret).update(`${timestamp}.${rawBody}`).digest("hex");
```

Failed deliveries are retried after 30 s, 2 min, 10 min, 1 h and 6 h, so deduplicate on the event id. Answer `410 Gone` to turn an alert off. `GET /v1/events/<id>` returns the exact body that was sent and its signature, which helps when the receiver is a chat app that doesn't show headers.

## Spam, safety and limits

- **Spam and dust.** With `asset: "any"`, a token CoinGecko can't price is held back as likely spam, a honeypot is held back, and a transfer worth under $0.01 is held back as likely address poisoning. They show up in `recent_events` with the reason, and in the message as "Ignored". Any token other than SOL, USDC and USDT carries CoinGecko's `risk`: GeckoTerminal score, honeypot flag, mint and freeze authority.
- **Hook URLs.** https only, public hostnames only (no IPs or local names), never SoHook itself, and redirects aren't followed. API responses show only the host, since a Discord or Telegram webhook URL holds a token.
- **Limits.** 10 alerts per key; 3 new keys a minute and 10 an hour per IP; 60 API calls a minute per key; 500 deliveries a day per key. An alert pauses itself after 60 events in an hour, or after 3 deliveries fail for good in a day, and `list_alerts` says why.

## How the CoinGecko API is used

All prices, USD values and risk data come from CoinGecko's on-chain API. Every message ends with "Data provided by CoinGecko", and price messages link the pool on GeckoTerminal.

- `GET /onchain/simple/networks/solana/token_price/{mints}`: the USD value of each transfer, for `min_usd` and the "≈ $" in messages. Under `asset: "any"`, a token with no price is held back as likely spam. Up to 30 mints a call, cached 60 s.
- `GET /onchain/networks/solana/tokens/{mint}/info`: the `risk` of any token other than SOL, USDC and USDT: GeckoTerminal score, honeypot flag, mint and freeze authority. Honeypots aren't forwarded. Cached 10 min.
- `GET /onchain/networks/solana/tokens/{mint}/pools`: when a `price_move` alert is created, the pool it watches: the busiest pool by 24 h volume where the token is the base token, preferring a USDC or USDT quote. This skips pools that only quote the token, which can show prices far from the market. Cached 10 min.
- `GET /onchain/networks/solana/pools/multi/{pools}`: once a minute, the price change over 5 m, 1 h, 6 h and 24 h of every watched pool, 50 pools a call.
- `GET /onchain/networks/solana/wallets/{wallet}/transfers`: when a wallet alert is created, up to 3 matching transfers from the last 7 days come back as `recent_activity`, so the agent can check the filter against what the wallet really does.

Data provided by [CoinGecko](https://www.coingecko.com/en/api).

## How Solana is used

SoHook reads Solana through [Helius](https://www.helius.dev).

- **One enhanced webhook for every watched wallet.** SoHook keeps a single Helius webhook (mainnet, all transaction types) whose address list is the set of wallets in active alerts. It creates, updates or deletes it as alerts change (`/v0/webhooks`), and deletes it when no wallet alert is left, so nothing is watched or billed for nothing. Helius proves each push with a shared secret in the `Authorization` header.
- **Parsed transactions.** Each push is Helius's enhanced transaction: `nativeTransfers` and `tokenTransfers` are matched against every alert on the wallet, by direction, asset, `min_amount` and `min_usd`. One event per transaction and alert, with a stable id, so a retried push isn't sent twice.
- **Token accounts too.** When a wallet alert is created, `getTokenAccountsByOwner` over Helius RPC (SPL Token and Token-2022 programs) lists the wallet's token accounts, and they are watched as well: a transfer into an existing token account may not mention the wallet itself.
- **Addresses.** A wallet must be a base58 public key that decodes to 32 bytes. `SOL` is native SOL, priced through wrapped SOL's mint; `WSOL` is wrapped SOL. Messages link the transaction on Solscan.

## Self-hosting

SoHook runs on Cloudflare Workers with a D1 database, and the free plan is enough. The site and the custom domain are a Cloudflare Pages project, which sends the API paths to the service over a service binding (`pages/`). You need a [Helius](https://www.helius.dev) API key and a [CoinGecko](https://www.coingecko.com/en/api) Pro API key; the on-chain wallet transfers endpoint needs a paid plan.

```sh
git clone https://github.com/lxhyl/sohook
cd sohook/worker
npm install
npx wrangler login
npx wrangler d1 create ehook                        # put the printed database_id in wrangler.jsonc
# in wrangler.jsonc, set PUBLIC_URL to your https origin and ALT_HOSTNAMES to <project>.pages.dev
npx wrangler d1 migrations apply ehook --remote
openssl rand -hex 32 | npx wrangler secret put HELIUS_AUTH_SECRET
openssl rand -hex 32 | npx wrangler secret put SIGNING_SECRET
npx wrangler secret put HELIUS_API_KEY              # paste the key
npx wrangler secret put COINGECKO_API_KEY           # paste the key
npx wrangler deploy

cd ../pages
../worker/node_modules/.bin/wrangler pages deploy --project-name <project> --branch main
```

Then add your domain to the Pages project (a CNAME at your DNS provider) and check `https://<your domain>/health`. The Worker has no workers.dev URL of its own (`workers_dev: false`); everything goes through the Pages front. Limits are vars in `worker/wrangler.jsonc`.

## Development

```sh
cd worker
cp .dev.vars.example .dev.vars   # your keys; git ignores .dev.vars
npm install
npm run db:migrate:local
npm run dev                      # http://127.0.0.1:8799
npm test
```

Checks against a live deployment (`BASE`, default `https://sohook.ozlab.xyz`):

- `node scripts/e2e-live.mjs`: the site, keys, every REST call and MCP tool, errors and limits. It deletes what it creates.
- `HOOK_URL=… TEST_WALLET=… node scripts/delivery-live.mjs`: one real wallet event and one price event to your hook, signatures checked, then everything deleted. `TEST_WALLET` is any wallet that receives USDC several times an hour. The script never prints `HOOK_URL`.
- `HOOK_URLS=… node scripts/hook-compat.mjs`: which body shapes a Discord, Slack or other webhook accepts.

## Layout

- `worker/src/`: the service. `index.ts` (routes), `mcp.ts` (MCP server), `core.ts` (alerts), `filter.ts`, `match.ts` (wallet events), `prices.ts` (price events), `deliver.ts` (signed POSTs and retries), `sync.ts` and `helius.ts` (the Helius webhook), `coingecko.ts`, `skill.md`.
- `worker/migrations/`, `worker/test/`, `worker/scripts/`.
- `pages/`: sohook.ozlab.xyz, the site, and the front that routes API paths to the service.

## License

MIT, see [LICENSE](LICENSE). The fonts are under the SIL Open Font License (`pages/public/fonts/OFL.txt`).
