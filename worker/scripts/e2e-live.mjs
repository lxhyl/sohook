#!/usr/bin/env node
// End-to-end check of the live service, the way a new agent would use it: the site, skill.md, keys,
// every REST call and MCP tool skill.md documents, and the errors and limits.
// Usage: node scripts/e2e-live.mjs            (BASE defaults to https://sohook.ozlab.xyz)
// It creates two keys (plus one more to hit the key rate limit), creates alerts with
// hook_url https://example.com/sohook-test on a random wallet with no activity and on price moves that
// won't fire, and deletes everything it made. Costs a few Helius credits (one webhook create and delete).

const BASE = (process.env.BASE ?? "https://sohook.ozlab.xyz").replace(/\/$/, "");
const HOOK = "https://example.com/sohook-test";
const results = [];
const created = []; // [key, alertId] to delete at the end

function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// This machine's network drops the odd request; retry those, never HTTP errors.
async function req(method, path, { key, body, raw, headers = {} } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(BASE + path, {
        method,
        headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...(body !== undefined || raw !== undefined ? { "content-type": "application/json" } : {}), ...headers },
        body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      return { status: res.status, type: res.headers.get("content-type") ?? "", text, json };
    } catch (e) {
      if (attempt >= 4) throw e;
      await new Promise((r) => setTimeout(r, 1000 * attempt));
    }
  }
}

let mcpId = 0;
async function mcp(key, method, params) {
  const r = await req("POST", "/mcp", { key, body: { jsonrpc: "2.0", id: ++mcpId, method, params }, headers: { accept: "application/json, text/event-stream" } });
  const line = r.text.split("\n").find((l) => l.startsWith("data: "));
  return { status: r.status, msg: line ? JSON.parse(line.slice(6)) : r.json };
}
const toolText = (m) => m?.result?.content?.[0]?.text ?? "";
const toolJson = (m) => {
  try {
    return JSON.parse(toolText(m));
  } catch {
    return null;
  }
};

function randomWallet() {
  const A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt("0x" + [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join(""));
  let s = "";
  while (n > 0n) {
    s = A[Number(n % 58n)] + s;
    n /= 58n;
  }
  return s;
}

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const QUIET = randomWallet();

// ---- 5. Site
{
  const home = await req("GET", "/");
  check("site: / is 200 html", home.status === 200 && home.type.startsWith("text/html"), `${home.status}`);
  check("site: / links skill.md", /\/skill\.md/.test(home.text));
  check("site: / doesn't point at a workers.dev host", !/workers\.dev/i.test(home.text));
  const fav = await req("GET", "/favicon.svg");
  check("site: /favicon.svg is 200 svg", fav.status === 200 && fav.type.includes("svg"), `${fav.status} ${fav.type}`);
  const skill = await req("GET", "/skill.md");
  check("site: /skill.md is 200 markdown", skill.status === 200 && skill.type.includes("markdown"), `${skill.status}`);
  check("site: skill.md uses this base and no workers.dev", skill.text.includes(`Base URL: ${BASE}`) && !/workers\.dev/i.test(skill.text));
  check("site: skill.md is SoHook", /^name: sohook-onchain-alerts$/m.test(skill.text) && skill.text.includes("x-sohook-signature"));
  const llms = await req("GET", "/llms.txt");
  check("site: /llms.txt is 200 and the same text", llms.status === 200 && llms.text === skill.text);
  const health = await req("GET", "/health");
  check("site: /health ok", health.status === 200 && health.json?.ok === true && health.json?.helius?.configured === true, JSON.stringify(health.json?.helius ?? {}));
}

// ---- 1. Keys
const k1 = await req("POST", "/v1/keys");
const KEY = k1.json?.api_key;
const SECRET = k1.json?.signing_secret;
check("keys: POST /v1/keys is 201", k1.status === 201, `${k1.status}`);
check("keys: api_key sohook_…, signing_secret whsec_…", KEY?.startsWith("sohook_") && SECRET?.startsWith("whsec_"));
check("keys: mcp url and docs on this base", k1.json?.mcp?.url === `${BASE}/mcp` && k1.json?.docs === `${BASE}/skill.md` && k1.json?.claude_code?.includes(`${BASE}/mcp`));
const k2 = await req("POST", "/v1/keys");
const KEY2 = k2.json?.api_key;
check("keys: second key", k2.status === 201 && KEY2 && KEY2 !== KEY);

// ---- 1. REST, every documented call and parameter
async function createOk(name, filter, key = KEY) {
  const r = await req("POST", "/v1/alerts", { key, body: { hook_url: HOOK, ...filter } });
  const ok = r.status === 201 && r.json?.id && r.json?.summary;
  check(`rest: create ${name}`, ok, ok ? r.json.summary : `${r.status} ${r.text.slice(0, 160)}`);
  if (r.json?.id) created.push([key, r.json.id]);
  return r.json;
}
const w1 = await createOk("wallet in, any asset, min_usd", { type: "wallet_transfer", address: QUIET, direction: "in", asset: "any", min_usd: 1000, label: "e2e wallet" });
check("rest: create returns masked hook_url and the account's signing secret", w1?.filter?.hook_url === "https://example.com/…" && w1?.signing?.secret === SECRET);
check("rest: summary to read back", typeof w1?.summary === "string" && w1.summary.includes("receives") && w1.summary.includes("$1,000"));
await createOk("wallet out, SOL, min_amount", { type: "wallet_transfer", address: QUIET, direction: "out", asset: "SOL", min_amount: 5 });
await createOk("wallet any, USDT", { type: "wallet_transfer", address: QUIET, direction: "any", asset: "USDT" });
await createOk("wallet in, USDC mint address", { type: "wallet_transfer", address: QUIET, asset: USDC });
await createOk("price SOL up 1h (defaults)", { type: "price_move", asset: "SOL", change_pct: 50 });
await createOk("price SOL down 5m", { type: "price_move", asset: "SOL", window: "5m", change_pct: 50, direction: "down" });
await createOk("price BONK mint any 6h", { type: "price_move", asset: BONK, window: "6h", change_pct: 90, direction: "any" });
await createOk("price USDT 24h", { type: "price_move", asset: "USDT", window: "24h", change_pct: 60 });

const list = await req("GET", "/v1/alerts", { key: KEY });
const mine = new Set(created.filter(([k]) => k === KEY).map(([, id]) => id));
check("rest: GET /v1/alerts lists them, active", list.status === 200 && Array.isArray(list.json) && [...mine].every((id) => list.json.some((a) => a.id === id && a.status === "active")), `${list.json?.length} alerts`);
check("rest: list masks hook_url", Array.isArray(list.json) && list.json.every((a) => !String(a.filter?.hook_url).includes("sohook-test")));
const events = await req("GET", "/v1/events?limit=10", { key: KEY });
check("rest: GET /v1/events is an array", events.status === 200 && Array.isArray(events.json), `${events.json?.length} events`);
const badLimit = await req("GET", "/v1/events?limit=abc", { key: KEY });
check("rest: /v1/events?limit=abc still answers", badLimit.status === 200 && Array.isArray(badLimit.json), `${badLimit.status}`);
const noEvent = await req("GET", "/v1/events/nope", { key: KEY });
check("rest: GET /v1/events/<unknown> is 404", noEvent.status === 404, `${noEvent.status}`);

// Helius follows the wallet alerts (one webhook for all addresses).
let h;
for (let i = 0; i < 9; i++) {
  h = (await req("GET", "/health")).json?.helius;
  if (h?.webhook_created && h?.in_sync) break;
  await new Promise((r) => setTimeout(r, 10_000));
}
check("helius: webhook created and in sync with the wallet alerts", h?.webhook_created && h?.in_sync && !h?.last_error, JSON.stringify(h));

// ---- 1. MCP
const init = await mcp(KEY, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check("mcp: initialize, server sohook, with instructions", init.status === 200 && init.msg?.result?.serverInfo?.name === "sohook" && (init.msg?.result?.instructions ?? "").includes("hook_url"));
const tools = await mcp(KEY, "tools/list", {});
const names = tools.msg?.result?.tools?.map((t) => t.name) ?? [];
check("mcp: 4 tools", ["create_alert", "list_alerts", "delete_alert", "recent_events"].every((n) => names.includes(n)), names.join(","));
const ca = tools.msg?.result?.tools?.find((t) => t.name === "create_alert");
check("mcp: create_alert requires type and hook_url", (ca?.inputSchema?.required ?? []).includes("hook_url") && (ca?.inputSchema?.required ?? []).includes("type"), JSON.stringify(ca?.inputSchema?.required));
const mc = await mcp(KEY, "tools/call", { name: "create_alert", arguments: { type: "price_move", asset: "SOL", window: "1h", change_pct: 40, direction: "up", hook_url: HOOK } });
const mcj = toolJson(mc.msg);
check("mcp: create_alert", mcj?.id && !mc.msg?.result?.isError, mcj?.summary ?? toolText(mc.msg).slice(0, 160));
if (mcj?.id) created.push([KEY, mcj.id]);
const ml = toolJson((await mcp(KEY, "tools/call", { name: "list_alerts", arguments: {} })).msg);
check("mcp: list_alerts has it", Array.isArray(ml) && ml.some((a) => a.id === mcj?.id));
const mr = toolJson((await mcp(KEY, "tools/call", { name: "recent_events", arguments: { limit: 5 } })).msg);
check("mcp: recent_events", Array.isArray(mr));
const mbad = await mcp(KEY, "tools/call", { name: "create_alert", arguments: { type: "wallet_transfer", address: "0x1234", hook_url: HOOK } });
check("mcp: bad filter is a clear tool error", mbad.msg?.result?.isError === true && toolText(mbad.msg).length > 10, toolText(mbad.msg).slice(0, 120));
const md = toolJson((await mcp(KEY, "tools/call", { name: "delete_alert", arguments: { id: mcj?.id } })).msg);
check("mcp: delete_alert", md?.deleted === true, JSON.stringify(md));
if (md?.deleted) created.splice(created.findIndex(([, id]) => id === mcj.id), 1);
const md2 = await mcp(KEY, "tools/call", { name: "delete_alert", arguments: { id: mcj?.id } });
check("mcp: delete again says not found", /not|no such|deleted":\s*false/i.test(toolText(md2.msg)), toolText(md2.msg).slice(0, 120));
const mwrong = await mcp("sohook_wrong", "tools/list", {});
check("mcp: wrong key is 401", mwrong.status === 401, `${mwrong.status}`);

// ---- 4. Errors and limits
async function rejects(name, filter, want, opts = {}) {
  const r = await req("POST", "/v1/alerts", { key: KEY, ...(opts.raw !== undefined ? { raw: opts.raw } : { body: filter }) });
  const msg = r.json?.error ?? r.text;
  check(`error: ${name}`, r.status === 400 && want.test(msg), `${r.status} ${String(msg).slice(0, 140)}`);
  if (r.json?.id) created.push([KEY, r.json.id]);
}
const noKey = await req("GET", "/v1/alerts");
check("error: no key is 401 with how to get one", noKey.status === 401 && /v1\/keys/.test(noKey.json?.error ?? ""), noKey.json?.error);
const wrong = await req("GET", "/v1/alerts", { key: "sohook_notarealkey" });
check("error: wrong key is 401", wrong.status === 401, `${wrong.status}`);
const W = { type: "wallet_transfer", address: QUIET };
await rejects("hook_url http", { ...W, hook_url: "http://example.com/x" }, /https/i);
await rejects("hook_url IP", { ...W, hook_url: "https://10.0.0.1/x" }, /public hostname|IP/i);
await rejects("hook_url localhost", { ...W, hook_url: "https://localhost/x" }, /public hostname|local/i);
await rejects("hook_url single-label", { ...W, hook_url: "https://intranet/x" }, /public hostname|local/i);
await rejects("hook_url our domain", { ...W, hook_url: `${BASE}/ingest/helius` }, /this service/i);
await rejects("hook_url our pages.dev", { ...W, hook_url: "https://sohook.pages.dev/x" }, /this service/i);
await rejects("hook_url missing", { ...W }, /hook_url/i);
await rejects("type missing", { address: QUIET, hook_url: HOOK }, /type/i);
await rejects("type unknown", { type: "nft_sale", hook_url: HOOK }, /type|nft_sale|invalid/i);
await rejects("address not Solana", { ...W, address: "0x1234", hook_url: HOOK }, /address|Solana/i);
await rejects("asset unknown symbol", { ...W, asset: "PEPE", hook_url: HOOK }, /PEPE|symbol|mint/i);
await rejects("min_usd negative", { ...W, min_usd: -5, hook_url: HOOK }, /min_usd|>=|positive|too small/i);
await rejects("direction invalid", { ...W, direction: "sideways", hook_url: HOOK }, /direction|in|out/i);
await rejects("price_move asset any", { type: "price_move", asset: "any", change_pct: 10, hook_url: HOOK }, /specific asset|any/i);
await rejects("price_move change_pct missing", { type: "price_move", asset: "SOL", hook_url: HOOK }, /change_pct/i);
await rejects("price_move change_pct 0", { type: "price_move", asset: "SOL", change_pct: 0, hook_url: HOOK }, /change_pct|>|positive|too small/i);
await rejects("price_move USDC (only ever a quote token)", { type: "price_move", asset: "USDC", change_pct: 5, hook_url: HOOK }, /base token|quote/i);
await rejects("price_move window 2h", { type: "price_move", asset: "SOL", change_pct: 10, window: "2h", hook_url: HOOK }, /window|5m|1h/i);
await rejects("body not JSON", null, /JSON/i, { raw: "{not json" });

// 10 alerts per key: KEY2 makes 10, the 11th must fail.
for (let i = 0; i < 10; i++) {
  const r = await req("POST", "/v1/alerts", { key: KEY2, body: { type: "price_move", asset: "SOL", change_pct: 60 + i, hook_url: HOOK } });
  if (r.json?.id) created.push([KEY2, r.json.id]);
}
const eleventh = await req("POST", "/v1/alerts", { key: KEY2, body: { type: "price_move", asset: "SOL", change_pct: 99, hook_url: HOOK } });
check("limit: 11th alert on one key is refused", eleventh.status === 400 && /limit|10/i.test(eleventh.json?.error ?? ""), `${eleventh.status} ${eleventh.json?.error}`);
if (eleventh.json?.id) created.push([KEY2, eleventh.json.id]);

// ---- cleanup, then the key rate limit: 3 new keys a minute and 10 an hour per IP. A run makes 3 to 5
// (2 at the start, more here until a 429), so two runs within the hour use most of this IP's keys.
let deleted = 0;
for (const [key, id] of created) {
  const r = await req("DELETE", `/v1/alerts/${id}`, { key });
  if (r.status === 200) deleted++;
}
check("cleanup: every test alert deleted", deleted === created.length, `${deleted}/${created.length}`);
const again = await req("DELETE", `/v1/alerts/${created[0]?.[1]}`, { key: KEY });
check("rest: DELETE an already deleted alert is 404", again.status === 404, `${again.status}`);
const left = await req("GET", "/v1/alerts", { key: KEY });
check("cleanup: list is empty", Array.isArray(left.json) && left.json.length === 0, `${left.json?.length}`);
for (let i = 0; i < 9; i++) {
  h = (await req("GET", "/health")).json?.helius;
  if (h && !h.webhook_created && h.in_sync) break;
  await new Promise((r) => setTimeout(r, 10_000));
}
check("helius: webhook deleted once no wallet alerts remain", h && !h.webhook_created && h.in_sync && !h.last_error, JSON.stringify(h));

let limited = null;
// Cloudflare's rate limiter is approximate (per location, eventually consistent): allow a few extra tries.
for (let i = 0; i < 8 && !limited; i++) {
  const r = await req("POST", "/v1/keys");
  if (r.status === 429) limited = r;
}
check("limit: new keys are rate-limited per IP (429)", limited && /try again|too many/i.test(limited.json?.error ?? ""), limited?.json?.error);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? `; failed: ${failed.map((f) => f.name).join("; ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
