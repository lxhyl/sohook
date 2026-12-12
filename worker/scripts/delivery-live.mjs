#!/usr/bin/env node
// Real delivery check against the live service, to a hook URL you own (Discord, Slack or any https URL).
// Usage: HOOK_URL='https://discord.com/api/webhooks/…' TEST_WALLET=<address> node scripts/delivery-live.mjs
//   TEST_WALLET: any busy Solana wallet that receives USDC several times an hour (a trading bot's, say;
//   a block explorer's recent transfers will turn one up). BASE (default https://sohook.ozlab.xyz) and
//   WAIT_MIN (default 15) are optional.
// It gets a fresh key, creates a wallet alert on TEST_WALLET (USDC in) and a SOL
// price alert that fires on any move (the cron checks prices once a minute). Each alert is deleted as soon as
// its first event has been tried, so your hook gets about two messages. Then it checks each delivery's
// signature against the key's signing_secret and that the Helius webhook went with the last wallet alert.
// HOOK_URL never appears in the output.

const BASE = (process.env.BASE ?? "https://sohook.ozlab.xyz").replace(/\/$/, "");
const HOOK_URL = (process.env.HOOK_URL ?? "").trim();
const WAIT_MS = Number(process.env.WAIT_MIN ?? 15) * 60_000;
const WALLET = (process.env.TEST_WALLET ?? "").trim();

if (!/^https:\/\//.test(HOOK_URL)) {
  console.error("Set HOOK_URL to an https URL, e.g. a Discord or Slack webhook. It is never printed.");
  process.exit(2);
}
if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(WALLET)) {
  console.error("Set TEST_WALLET to a Solana wallet that receives USDC several times an hour.");
  process.exit(2);
}

// Nothing printed may contain the hook URL or its secret parts.
const secretParts = [HOOK_URL, ...new URL(HOOK_URL).pathname.split("/").filter((p) => p.length >= 12), new URL(HOOK_URL).search.slice(1)].filter(Boolean);
const redact = (s) => secretParts.reduce((acc, p) => acc.split(p).join("<redacted>"), String(s));
const log = (s) => console.log(redact(s));

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function req(method, path, { key, body } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, text, json };
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

async function hmacHex(secret, msg) {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return Buffer.from(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(msg))).toString("hex");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alerts = [];
let KEY;

async function cleanup() {
  for (const id of alerts.splice(0)) {
    const r = await req("DELETE", `/v1/alerts/${id}`, { key: KEY }).catch(() => ({ status: 0 }));
    check(`cleanup: delete ${id}`, r.status === 200 || r.status === 404, `${r.status}`);
  }
}
process.on("SIGINT", async () => {
  log("\nInterrupted: deleting the test alerts…");
  await cleanup();
  process.exit(130);
});

try {
  const k = await req("POST", "/v1/keys");
  KEY = k.json?.api_key;
  const SECRET = k.json?.signing_secret;
  check("key issued", k.status === 201 && KEY && SECRET, `${k.status}${k.json?.error ? " " + k.json.error : ""}`);
  if (!KEY) throw new Error("no key (rate-limited? wait a minute and rerun)");

  const wallet = await req("POST", "/v1/alerts", {
    key: KEY,
    body: { type: "wallet_transfer", address: WALLET, direction: "in", asset: "USDC", min_usd: 1, label: "SoHook delivery test: wallet", hook_url: HOOK_URL },
  });
  if (wallet.json?.id) alerts.push(wallet.json.id);
  check("wallet alert created", wallet.status === 201, wallet.json?.summary ?? wallet.text.slice(0, 200));
  const price = await req("POST", "/v1/alerts", {
    key: KEY,
    body: { type: "price_move", asset: "SOL", window: "5m", change_pct: 0.01, direction: "any", label: "SoHook delivery test: price", hook_url: HOOK_URL },
  });
  if (price.json?.id) alerts.push(price.json.id);
  check("price alert created", price.status === 201, price.json?.summary ?? price.text.slice(0, 200));
  check("hook_url is masked in the API", ![wallet.text, price.text].some((t) => secretParts.some((p) => t.includes(p))));

  // Wait for one event of each type whose delivery has been tried at least once.
  const want = { [wallet.json?.id]: "wallet_transfer", [price.json?.id]: "price_move" };
  const done = {};
  const started = Date.now();
  log(`Waiting up to ${WAIT_MS / 60_000} min for one wallet event and one price event…`);
  while (Object.keys(done).length < 2 && Date.now() - started < WAIT_MS) {
    await sleep(15_000);
    const ev = await req("GET", "/v1/events?limit=50", { key: KEY });
    for (const e of Array.isArray(ev.json) ? ev.json : []) {
      if (!want[e.alert_id] || done[e.alert_id]) continue;
      if (e.status === "forwarded" && e.delivery?.attempts >= 1) {
        done[e.alert_id] = e;
        // One message per type is enough: stop this alert now.
        const i = alerts.indexOf(e.alert_id);
        if (i >= 0) {
          alerts.splice(i, 1);
          const del = await req("DELETE", `/v1/alerts/${e.alert_id}`, { key: KEY });
          check(`cleanup: delete ${e.alert_id} after its first event`, del.status === 200, `${del.status}`);
        }
      }
      if (e.status === "suppressed") log(`  note: an event was suppressed: ${e.reason}`);
    }
    log(`  ${Math.round((Date.now() - started) / 1000)}s: ${Object.values(done).map((e) => `${want[e.alert_id]} ${e.delivery.status}`).join(", ") || "nothing delivered yet"}`);
  }

  for (const [alertId, type] of Object.entries(want)) {
    const e = done[alertId];
    check(`${type}: an event arrived`, !!e, e ? `${e.id} at ${e.at}: ${e.message}` : "none within the wait");
    if (!e) continue;
    check(`${type}: delivered (your hook answered 2xx)`, e.delivery.status === "sent" && e.delivery.last_http_status >= 200 && e.delivery.last_http_status < 300, `${e.delivery.status}, HTTP ${e.delivery.last_http_status ?? "-"}${e.delivery.last_error ? `, ${e.delivery.last_error}` : ""}, attempts ${e.delivery.attempts}`);
    const one = await req("GET", `/v1/events/${encodeURIComponent(e.id)}`, { key: KEY });
    const d = one.json?.delivery;
    const expected = `sha256=${await hmacHex(SECRET, `${d?.signed_at}.${one.json?.body}`)}`;
    check(`${type}: signature matches signing_secret`, d?.signature && d.signature === expected, d?.signature ? "HMAC_SHA256(secret, `${x-sohook-timestamp}.${body}`)" : `no signature recorded (${one.status})`);
    let body = null;
    try {
      body = JSON.parse(one.json?.body ?? "");
    } catch {}
    check(`${type}: body has content and text for Discord/Slack, under 2000 chars`, body?.type === type && body.content && body.content === body.text && body.content.length <= 2000, body ? `${body.content.length} chars` : "unparsable");
    if (body) log(`  message:\n    ${body.content.split("\n").join("\n    ")}`);
  }
} catch (e) {
  check("run", false, e instanceof Error ? e.message : String(e));
} finally {
  await cleanup();
  // Deleting an alert also stops the retries still queued for it.
  if (KEY) {
    const ev = await req("GET", "/v1/events?limit=50", { key: KEY });
    const queued = (Array.isArray(ev.json) ? ev.json : []).filter((e) => e.delivery?.status === "pending");
    check("no deliveries left queued after the delete", queued.length === 0, queued.length ? `${queued.length} still pending` : "");
  }
  if (KEY) {
    const left = await req("GET", "/v1/alerts", { key: KEY });
    check("no test alerts left", Array.isArray(left.json) && left.json.length === 0, `${left.json?.length}`);
  }
  let h;
  for (let i = 0; i < 12; i++) {
    h = (await req("GET", "/health")).json?.helius;
    if (h && !h.webhook_created && h.in_sync) break;
    await sleep(10_000);
  }
  check("Helius webhook deleted (no wallet alerts left)", h && !h.webhook_created && h.in_sync && !h.last_error, JSON.stringify(h));
  const failed = results.filter((r) => !r.ok);
  log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((f) => f.name).join("; ")}` : ""}`);
  process.exit(failed.length ? 1 : 0);
}
