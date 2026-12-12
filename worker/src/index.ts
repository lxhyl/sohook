import { createMcpHandler } from "agents/mcp/server";
import { ownHostnames, type AppEnv } from "./env";
import { authenticate, createAccount, keyFromRequest } from "./auth";
import { createAlert, deleteAlert, getEvent, listAlerts, recentEvents, UserError } from "./core";
import { deliverPending, signingSecret, VERIFY_HOWTO } from "./deliver";
import { processHeliusPayload } from "./match";
import { buildMcpServer } from "./mcp";
import { checkPriceAlerts } from "./prices";
import { heliusStatus, syncHelius, syncIfDirty } from "./sync";
import { hmacHex, json, nowSec, safeEqual, sha256Hex } from "./util";
import skill from "./skill.md";

/**
 * The address to print in docs and key responses: the host the request came in on when it is one of
 * ours (so the site's domain shows its own address), else PUBLIC_URL.
 */
function baseUrl(env: AppEnv, req: Request): string {
  const u = new URL(req.url);
  if (u.protocol === "https:" && ownHostnames(env).includes(u.hostname.toLowerCase())) return u.origin;
  return (env.PUBLIC_URL || u.origin).replace(/\/$/, "");
}

const NO_KEY = "Missing or invalid API key. Get one with: curl -X POST <this service>/v1/keys";

/** Per-key request limit; a missing binding (older config) means no limit. */
async function overLimit(env: AppEnv, req: Request): Promise<boolean> {
  if (!env.API_LIMITER) return false;
  const key = keyFromRequest(req) ?? "";
  return !(await env.API_LIMITER.limit({ key: (await sha256Hex(key)).slice(0, 32) })).success;
}

const KEYS_PER_MINUTE = 3;
const KEYS_PER_HOUR = 10;

function tooManyKeys(seconds: number): Response {
  const s = Math.max(1, Math.ceil(seconds));
  return new Response(JSON.stringify({ error: `Too many new keys from this address; try again in ${s} seconds.`, retry_after: s }, null, 2), {
    status: 429,
    headers: { "content-type": "application/json; charset=utf-8", "retry-after": String(s) },
  });
}

/**
 * At most KEYS_PER_MINUTE and KEYS_PER_HOUR new keys per visitor IP. KEY_LIMITER is a cheap first filter
 * but approximate (it let ten through in a row in testing); the count in D1 is exact, one statement.
 */
async function keyAllowed(req: Request, env: AppEnv): Promise<Response | null> {
  // The Pages front sets x-sohook-client-ip from its own cf-connecting-ip, overwriting any value a
  // client sent; this Worker has no other public route (workers_dev is off).
  const ip = req.headers.get("x-sohook-client-ip") ?? req.headers.get("cf-connecting-ip") ?? "unknown";
  if (env.KEY_LIMITER && !(await env.KEY_LIMITER.limit({ key: ip })).success) return tooManyKeys(60);
  const ipHash = (await hmacHex(env.SIGNING_SECRET ?? "", `ip:${ip}`)).slice(0, 32);
  const now = nowSec();
  const [granted] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO key_grants (ip_hash, at) SELECT ?1, ?2
       WHERE (SELECT COUNT(*) FROM key_grants WHERE ip_hash = ?1 AND at > ?2 - 60) < ${KEYS_PER_MINUTE}
         AND (SELECT COUNT(*) FROM key_grants WHERE ip_hash = ?1 AND at > ?2 - 3600) < ${KEYS_PER_HOUR}`,
    ).bind(ipHash, now),
    env.DB.prepare("DELETE FROM key_grants WHERE at <= ? - 3600").bind(now),
  ]);
  if (granted!.meta.changes) return null;
  const w = await env.DB.prepare(
    "SELECT SUM(at > ?2 - 60) AS minute, MIN(CASE WHEN at > ?2 - 60 THEN at END) AS first_minute, MIN(at) AS first_hour FROM key_grants WHERE ip_hash = ?1 AND at > ?2 - 3600",
  )
    .bind(ipHash, now)
    .first<{ minute: number | null; first_minute: number | null; first_hour: number | null }>();
  return (w?.minute ?? 0) >= KEYS_PER_MINUTE ? tooManyKeys((w!.first_minute ?? now) + 60 - now) : tooManyKeys((w?.first_hour ?? now) + 3600 - now);
}

async function newKey(req: Request, env: AppEnv): Promise<Response> {
  const refused = await keyAllowed(req, env);
  if (refused) return refused;
  const { userId, key } = await createAccount(env);
  const base = baseUrl(env, req);
  return json(
    {
      api_key: key,
      signing_secret: await signingSecret(env, userId),
      note: "The api_key is shown once. Send it as `Authorization: Bearer <api_key>`. Every POST to your hook_url is signed with signing_secret, which each created alert also returns.",
      how_to_verify: VERIFY_HOWTO,
      mcp: { url: `${base}/mcp`, header: `Authorization: Bearer ${key}` },
      claude_code: `claude mcp add --transport http sohook ${base}/mcp --header "Authorization: Bearer ${key}"`,
      docs: `${base}/skill.md`,
    },
    201,
  );
}

async function api(req: Request, env: AppEnv, ctx: ExecutionContext, url: URL): Promise<Response> {
  if (url.pathname === "/v1/keys" && req.method === "POST") return newKey(req, env);
  const user = await authenticate(env, req);
  if (!user) return json({ error: NO_KEY }, 401);
  if (await overLimit(env, req)) return json({ error: "Rate limit: 60 requests a minute per key." }, 429);
  try {
    if (url.pathname === "/v1/alerts" && req.method === "GET") return json(await listAlerts(env, user));
    if (url.pathname === "/v1/alerts" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || typeof body !== "object") return json({ error: "Body must be a JSON filter object." }, 400);
      const created = await createAlert(env, user, body);
      ctx.waitUntil(syncHelius(env));
      return json(created, 201);
    }
    const m = url.pathname.match(/^\/v1\/alerts\/([\w-]+)$/);
    if (m && req.method === "DELETE") {
      const res = await deleteAlert(env, user, m[1]!);
      ctx.waitUntil(syncHelius(env));
      return json(res, res.deleted ? 200 : 404);
    }
    const ev = url.pathname.match(/^\/v1\/events\/(.+)$/);
    if (ev && req.method === "GET") {
      const e = await getEvent(env, user, decodeURIComponent(ev[1]!));
      return e ? json(e) : json({ error: "No such event for this key." }, 404);
    }
    if (url.pathname === "/v1/events" && req.method === "GET") {
      return json(await recentEvents(env, user, Number(url.searchParams.get("limit") ?? 10)));
    }
    return json({ error: "Not found" }, 404);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    throw e;
  }
}

async function runCron(env: AppEnv): Promise<void> {
  // Sequential on purpose: deliverPending picks up what checkPriceAlerts just queued.
  for (const [name, step] of [
    ["prices", () => checkPriceAlerts(env)],
    ["deliveries", () => deliverPending(env)],
    ["helius-sync", () => syncIfDirty(env)],
  ] as const) {
    try {
      await step();
    } catch (e) {
      console.error(`cron ${name} failed:`, e instanceof Error ? e.message : e);
    }
  }
}

export default {
  async fetch(req: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (path === "/health") return json({ ok: true, helius: await heliusStatus(env) });

      if (path === "/skill.md" || path === "/llms.txt") {
        return new Response(skill.replaceAll("{{BASE}}", baseUrl(env, req)), { headers: { "content-type": "text/markdown; charset=utf-8" } });
      }

      if (path === "/mcp") {
        const user = await authenticate(env, req);
        if (!user) return json({ error: NO_KEY }, 401, { "www-authenticate": 'Bearer realm="sohook"' });
        if (await overLimit(env, req)) return json({ error: "Rate limit: 60 requests a minute per key." }, 429);
        const own = ownHostnames(env);
        const hostnames = own.length ? [...own, "localhost", "127.0.0.1"] : undefined;
        const handler = createMcpHandler(() => buildMcpServer(env, user), { route: "/mcp", ...(hostnames ? { allowedHostnames: hostnames } : {}) });
        const res = await handler(req, env, ctx);
        // A tool may have changed the watched addresses; push them to Helius after responding.
        ctx.waitUntil(syncIfDirty(env));
        return res;
      }

      if (path.startsWith("/v1/")) return await api(req, env, ctx, url);

      if (path === "/ingest/helius" && req.method === "POST") {
        if (!env.HELIUS_AUTH_SECRET) return json({ error: "not configured" }, 503);
        if (!(await safeEqual(req.headers.get("authorization") ?? "", `Bearer ${env.HELIUS_AUTH_SECRET}`))) return json({ error: "unauthorized" }, 401);
        const payload = await req.json().catch(() => null);
        if (payload === null) return json({ error: "bad json" }, 400);
        // Acknowledge at once: Helius retries only 3 times, a second apart.
        ctx.waitUntil(
          processHeliusPayload(env, payload)
            // Up to 5 POSTs right away; any more wait for the next cron run (within a minute).
            .then((ids) => (ids.length ? deliverPending(env, { eventIds: ids, limit: 5 }) : null))
            .then(() => syncIfDirty(env))
            .catch((e) => console.error("ingest failed:", e instanceof Error ? e.message : e)),
        );
        return json({ ok: true });
      }

      if (path === "/") {
        return new Response(
          `SoHook: on-chain alerts for AI agents (Solana). Matching events are POSTed to your hook_url.\n` +
            `Get a key: curl -X POST ${baseUrl(env, req)}/v1/keys\nAgents: ${baseUrl(env, req)}/skill.md\nMCP: ${baseUrl(env, req)}/mcp\n`,
          { headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }
      return json({ error: "Not found" }, 404);
    } catch (e) {
      console.error("request failed:", e instanceof Error ? e.stack : e);
      return json({ error: "Internal error" }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<AppEnv>;
