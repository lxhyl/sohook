import type { AppEnv } from "./env";
import { Helius, HeliusError } from "./helius";
import { getMeta, setMeta, HELIUS_DIRTY } from "./db";
import { sha256Hex, nowSec } from "./util";

const MIN_SYNC_INTERVAL = 20; // seconds; every edit costs 100 Helius credits

/** Every address Helius should watch: active wallets, plus their token accounts. */
export async function desiredAddresses(env: AppEnv): Promise<string[]> {
  const wallets = await env.DB.prepare("SELECT DISTINCT address FROM alerts WHERE active = 1 AND type = 'wallet_transfer' AND address IS NOT NULL").all<{ address: string }>();
  const set = new Set(wallets.results.map((r) => r.address));
  if (env.WATCH_TOKEN_ACCOUNTS === "true" && set.size > 0) {
    const accounts = await env.DB.prepare(
      "SELECT t.account FROM token_accounts t JOIN (SELECT DISTINCT address FROM alerts WHERE active = 1 AND type = 'wallet_transfer') a ON a.address = t.owner",
    ).all<{ account: string }>();
    for (const r of accounts.results) set.add(r.account);
  }
  return [...set].sort();
}

export interface SyncResult {
  status: "skipped" | "unchanged" | "created" | "updated" | "deleted" | "deferred" | "error";
  detail?: string;
  addresses?: number;
}

/**
 * Brings the single Helius webhook in line with D1. Cheap to call often: it does nothing when
 * the address list is unchanged, and defers when the last edit was under MIN_SYNC_INTERVAL ago.
 */
export async function syncHelius(env: AppEnv, opts: { force?: boolean; fetcher?: typeof fetch } = {}): Promise<SyncResult> {
  if (!env.HELIUS_API_KEY || !env.HELIUS_AUTH_SECRET || !env.PUBLIC_URL) {
    return { status: "skipped", detail: "HELIUS_API_KEY, HELIUS_AUTH_SECRET and PUBLIC_URL must all be set" };
  }
  const addresses = await desiredAddresses(env);
  const hash = await sha256Hex(`${env.HELIUS_WEBHOOK_TYPE}|${env.PUBLIC_URL}|${addresses.join(",")}`);
  let webhookId = await getMeta(env.DB, "helius_webhook_id");
  if (!opts.force && webhookId && (await getMeta(env.DB, "helius_synced_hash")) === hash) {
    await setMeta(env.DB, HELIUS_DIRTY, "0");
    return { status: "unchanged", addresses: addresses.length };
  }
  const last = Number((await getMeta(env.DB, "helius_last_sync_at")) ?? 0);
  if (!opts.force && nowSec() - last < MIN_SYNC_INTERVAL) {
    await setMeta(env.DB, HELIUS_DIRTY, "1");
    return { status: "deferred", addresses: addresses.length };
  }
  if (addresses.length === 0 && !webhookId) {
    await setMeta(env.DB, HELIUS_DIRTY, "0"); // nothing to watch and no webhook yet: in sync
    return { status: "unchanged", addresses: 0 };
  }

  const helius = new Helius(env.HELIUS_API_BASE, env.HELIUS_API_KEY, opts.fetcher);
  const webhookURL = `${env.PUBLIC_URL.replace(/\/$/, "")}/ingest/helius`;
  const config = {
    webhookURL,
    webhookType: env.HELIUS_WEBHOOK_TYPE,
    transactionTypes: ["ANY"],
    accountAddresses: addresses,
    authHeader: `Bearer ${env.HELIUS_AUTH_SECRET}`,
  };
  try {
    await setMeta(env.DB, "helius_last_sync_at", String(nowSec()));
    if (addresses.length === 0) {
      // Helius rejects an empty address list, and a webhook left on the old list keeps billing a
      // credit per transaction. Delete it; the next alert creates a new one.
      await helius.deleteWebhook(webhookId!).catch((e: unknown) => {
        if (!(e instanceof HeliusError && e.message.includes("→ 404"))) throw e; // already gone
      });
      for (const [k, v] of [["helius_webhook_id", ""], ["helius_synced_url", ""], ["helius_synced_hash", hash], ["helius_addresses", "0"], ["helius_last_error", ""], [HELIUS_DIRTY, "0"]] as const) {
        await setMeta(env.DB, k, v);
      }
      return { status: "deleted", addresses: 0 };
    }
    let status: SyncResult["status"];
    if (!webhookId) {
      // Reuse a webhook that already points here (say, after the D1 meta row was lost).
      const existing = (await helius.listWebhooks()).find((w) => w.webhookURL === webhookURL);
      webhookId = existing ? existing.webhookID : (await helius.createWebhook(config)).webhookID;
      status = existing ? "updated" : "created";
      if (existing) await helius.updateWebhook(webhookId, config);
      await setMeta(env.DB, "helius_webhook_id", webhookId);
    } else {
      await helius.updateWebhook(webhookId, config);
      status = "updated";
    }
    await setMeta(env.DB, "helius_synced_hash", hash);
    await setMeta(env.DB, HELIUS_DIRTY, "0");
    await setMeta(env.DB, "helius_last_error", "");
    await setMeta(env.DB, "helius_addresses", String(addresses.length));
    await setMeta(env.DB, "helius_synced_url", webhookURL);
    return { status, addresses: addresses.length };
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e);
    await setMeta(env.DB, "helius_last_error", detail);
    await setMeta(env.DB, HELIUS_DIRTY, "1");
    console.error("helius sync failed:", detail);
    return { status: "error", detail };
  }
}

/** For /health: whether Helius is pushing to this deployment, and for how many addresses. No secrets. */
export async function heliusStatus(env: AppEnv) {
  const rows = (await env.DB.prepare("SELECT key, value FROM meta WHERE key LIKE 'helius_%'").all<{ key: string; value: string }>()).results;
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const at = Number(m.get("helius_last_sync_at") ?? 0);
  const wanted = await desiredAddresses(env);
  return {
    configured: Boolean(env.HELIUS_API_KEY && env.HELIUS_AUTH_SECRET && env.PUBLIC_URL),
    webhook_created: Boolean(m.get("helius_webhook_id")),
    addresses_wanted: wanted.length,
    addresses_synced: Number(m.get("helius_addresses") ?? 0),
    in_sync: m.get(HELIUS_DIRTY) !== "1" && Number(m.get("helius_addresses") ?? 0) === wanted.length,
    last_sync_at: at ? new Date(at * 1000).toISOString() : null,
    last_error: m.get("helius_last_error") || null,
  };
}

export async function syncIfDirty(env: AppEnv): Promise<SyncResult | null> {
  if ((await getMeta(env.DB, HELIUS_DIRTY)) === "1") return syncHelius(env);
  // A new PUBLIC_URL (say, a custom domain) must reach Helius too, though no alert changed.
  const synced = await getMeta(env.DB, "helius_synced_url");
  if (synced && env.PUBLIC_URL && synced !== `${env.PUBLIC_URL.replace(/\/$/, "")}/ingest/helius`) return syncHelius(env);
  return null;
}
