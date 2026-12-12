import { describe, expect, it } from "vitest";
import { parseEnhanced } from "../src/helius";
import nftSale from "./fixtures/helius-nft-sale.json";
import usdcIn from "./fixtures/helius-usdc-in.json";

const WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

describe("parseEnhanced", () => {
  it("reads an exact SPL amount from balance changes, with the counterparty from tokenTransfers", () => {
    const { transfers } = parseEnhanced(usdcIn);
    const t = transfers.find((x) => x.owner === WALLET && x.mint === USDC);
    expect(t).toMatchObject({ direction: "in", amount: 1250.5, counterparty: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" });
    const sent = transfers.find((x) => x.owner === "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" && x.mint === USDC);
    expect(sent).toMatchObject({ direction: "out", amount: 1250.5, counterparty: WALLET });
  });

  it("reports native SOL in SOL, not lamports", () => {
    const { transfers } = parseEnhanced(usdcIn);
    const sol = transfers.find((x) => x.owner === WALLET && x.mint === "SOL");
    expect(sol).toMatchObject({ direction: "in", amount: 0.0000015 });
  });

  it("lists token accounts with their owners", () => {
    const { tokenAccounts } = parseEnhanced(usdcIn);
    expect(tokenAccounts).toContainEqual({ owner: WALLET, account: "BAs1jBX6kmTB9vDdPoHyfMnUmkEw89zxL8nJVXgbBA8m", mint: USDC });
  });

  it("parses the Helius docs example (an NFT sale)", () => {
    const { transfers } = parseEnhanced(nftSale);
    const nft = transfers.find((x) => x.mint === "FdsNQE5EeCe57tbEYCRV1JwW5dzNCof7MUTaGWhmzYqu" && x.direction === "in");
    expect(nft).toMatchObject({ owner: "CKs1E69a2e9TmH4mKKLrXFF8kD3ZnwKjoEuXa6sz9WqX", amount: 1 });
    const buyerSol = transfers.find((x) => x.owner === "CKs1E69a2e9TmH4mKKLrXFF8kD3ZnwKjoEuXa6sz9WqX" && x.mint === "SOL" && x.direction === "out");
    expect(buyerSol!.amount).toBeGreaterThan(72);
  });

  it("skips failed transactions", () => {
    const failed = [{ ...(usdcIn as object[])[0], transactionError: { InstructionError: [0, "Custom"] } }];
    expect(parseEnhanced(failed).transfers).toEqual([]);
  });
});
