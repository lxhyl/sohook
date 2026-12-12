export interface AppEnv {
  DB: D1Database;
  KEY_LIMITER?: RateLimit; // POST /v1/keys, per IP
  API_LIMITER?: RateLimit; // authenticated calls, per key

  PUBLIC_URL: string;
  HELIUS_API_BASE: string;
  HELIUS_WEBHOOK_TYPE: string;
  COINGECKO_BASE: string;
  WATCH_TOKEN_ACCOUNTS: string;
  MAX_ALERTS_PER_USER: string;
  MAX_WATCHED_WALLETS: string;
  MAX_DELIVERIES_PER_DAY: string;
  MAX_EVENTS_PER_ALERT_HOUR: string;
  DELIVERIES_PER_RUN?: string;
  /** Other hostnames that reach this Worker (the Pages domain, workers.dev), comma-separated. */
  ALT_HOSTNAMES?: string;
  /** "true" only in local dev: lets hook_url be http://localhost. */
  DEV_ALLOW_LOCAL_HOOKS?: string;

  // Secrets. Each is optional so local dev runs with a partial .dev.vars.
  HELIUS_API_KEY?: string;
  HELIUS_AUTH_SECRET?: string;
  COINGECKO_API_KEY?: string;
  SIGNING_SECRET?: string;
}

export function intVar(v: string | undefined, fallback: number): number {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Every hostname this service answers on: PUBLIC_URL's and ALT_HOSTNAMES. */
export function ownHostnames(env: Pick<AppEnv, "PUBLIC_URL" | "ALT_HOSTNAMES">): string[] {
  const hosts = (env.ALT_HOSTNAMES ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
  if (env.PUBLIC_URL) hosts.unshift(new URL(env.PUBLIC_URL).hostname.toLowerCase());
  return [...new Set(hosts)];
}
