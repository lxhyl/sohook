import { describe, expect, it } from "vitest";
import { Helius, HeliusError } from "../src/helius";

function recorder(status = 200, body: unknown = { webhookID: "wh_1" }) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, fetcher };
}

describe("Helius webhook API", () => {
  it("creates and updates with the full config", async () => {
    const { calls, fetcher } = recorder();
    const h = new Helius("https://mainnet.helius-rpc.com", "k3y", fetcher);
    const config = { webhookURL: "https://x.workers.dev/ingest/helius", webhookType: "enhanced", transactionTypes: ["ANY"], accountAddresses: ["A", "B"], authHeader: "Bearer s" };
    await h.createWebhook(config);
    await h.updateWebhook("wh_1", config);
    expect(calls[0]!.url).toBe("https://mainnet.helius-rpc.com/v0/webhooks?api-key=k3y");
    expect(calls[0]!.init?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual(config);
    expect(calls[1]!.url).toBe("https://mainnet.helius-rpc.com/v0/webhooks/wh_1?api-key=k3y");
    expect(calls[1]!.init?.method).toBe("PUT");
  });

  it("keeps the API key out of error messages", async () => {
    const { fetcher } = recorder(401, { error: "bad key" });
    const h = new Helius("https://mainnet.helius-rpc.com", "s3cret-key", fetcher);
    const err = await h.listWebhooks().catch((e) => e);
    expect(err).toBeInstanceOf(HeliusError);
    expect(String(err.message)).not.toContain("s3cret-key");
  });
});
