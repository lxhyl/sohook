import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppEnv } from "./env";
import type { UserRow } from "./db";
import { FilterInput } from "./filter";
import { createAlert, deleteAlert, listAlerts, recentEvents, UserError } from "./core";

const INSTRUCTIONS = `On-chain alerts for Solana. Each alert has a hook_url; when it matches, that URL gets a signed JSON POST:
a compact event with "content" and "text" (the same plain-text message, so Discord, Slack and Telegram webhooks can post it as is)
plus the facts behind it: transfers with CoinGecko USD values and token risk flags, or the price move, and an explorer link.
Turn the user's request into one create_alert call, then read the returned "summary" back to the user to confirm it.
Examples:
- "tell me when my wallet 7xKX... receives more than $1000" → {"type":"wallet_transfer","address":"7xKX...","direction":"in","asset":"any","min_usd":1000,"hook_url":"https://..."}
- "ping me if BONK pumps 20% in an hour" → {"type":"price_move","asset":"<BONK mint>","window":"1h","change_pct":20,"direction":"up","hook_url":"https://..."}
Symbols resolve only for SOL, USDC and USDT; for other tokens pass the mint address (CoinGecko's MCP can look it up).
With asset "any", transfers of tokens CoinGecko can't price, honeypots and dust are not forwarded; recent_events shows them with the reason.`;

function result(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function failure(e: unknown) {
  const msg = e instanceof UserError ? e.message : `Internal error: ${e instanceof Error ? e.message : String(e)}`;
  return { content: [{ type: "text" as const, text: msg }], isError: true };
}

export function buildMcpServer(env: AppEnv, user: UserRow): McpServer {
  const server = new McpServer({ name: "sohook", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "create_alert",
    {
      description:
        "Create an on-chain alert. wallet_transfer: a Solana wallet sends/receives tokens (optionally above a USD value). price_move: a Solana token's price moves by change_pct within a window. Matching events are POSTed to hook_url. Returns an id, a one-line summary to confirm with the user, and the secret that signs each POST.",
      inputSchema: z.object(FilterInput),
    },
    async (input) => {
      try {
        return result(await createAlert(env, user, input));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "list_alerts",
    { description: "List this account's alerts: active ones, and any the service paused (with the reason).", inputSchema: z.object({}) },
    async () => {
      try {
        return result(await listAlerts(env, user));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "delete_alert",
    { description: "Delete an alert by id.", inputSchema: z.object({ id: z.string().describe("The alert id, e.g. al_xxx") }) },
    async ({ id }) => {
      try {
        return result(await deleteAlert(env, user, id));
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    "recent_events",
    {
      description:
        "What fired recently, newest first: events forwarded to hook_url, and transfers ignored (spam, dust, honeypot) with the reason. Each has its message, the numbers behind it, and source links.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional().describe("Default 10") }),
    },
    async ({ limit }) => {
      try {
        return result(await recentEvents(env, user, limit ?? 10));
      } catch (e) {
        return failure(e);
      }
    },
  );

  return server;
}
