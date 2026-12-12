import { ownHostnames, type AppEnv } from "./env";

export class HookUrlError extends Error {}

/**
 * hook_url must be https on a real hostname: no IP literals, no localhost, no single-label
 * names, and not this service itself. Local dev can allow http://localhost.
 */
export function checkHookUrl(env: Pick<AppEnv, "PUBLIC_URL" | "ALT_HOSTNAMES" | "DEV_ALLOW_LOCAL_HOOKS">, raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HookUrlError("hook_url is not a valid URL.");
  }
  const host = u.hostname.toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  if (env.DEV_ALLOW_LOCAL_HOOKS === "true" && local) return u;
  if (u.protocol !== "https:") throw new HookUrlError("hook_url must use https.");
  if (u.username || u.password) throw new HookUrlError("hook_url must not contain credentials.");
  if (local || /^[\d.]+$/.test(host) || host.startsWith("[") || !host.includes(".") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new HookUrlError("hook_url must be a public hostname, not an IP address or local name.");
  }
  if (ownHostnames(env).includes(host)) {
    throw new HookUrlError("hook_url can't point at this service.");
  }
  return u;
}

/** For API responses and summaries: chat webhook URLs carry their token in the path or query. */
export function maskHookUrl(url: string): string {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname.length > 1 || u.search ? "/…" : ""}`;
}
