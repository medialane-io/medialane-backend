import { describe, expect, mock, test } from "bun:test";

mock.module("../../../utils/recipientWallets.js", () => ({
  resolveRecipientWallets: async (_chain: string, emails: string[]) => emails.map((email) => ({ email, walletAddress: null })),
}));
import { Hono } from "hono";
import { registerBuildRoutes } from "./build.js";
import { sdkIntent } from "../../../orchestrator/intent/sdkIntent.js";
import type { AppEnv } from "../../../types/hono.js";

const ME = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function app() {
  const a = new Hono<AppEnv>();
  a.use("*", async (c, next) => {
    c.set("account", { id: "app", status: "ACTIVE" } as never);
    await next();
  });
  registerBuildRoutes(a);
  return a;
}

const post = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("action intent routes", () => {
  test("an unsupported token is a 400 with the reason", async () => {
    const res = await app().request("/transfer-token", post({ owner: ME, token: "0x999", recipient: ME, amount: "1" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That token is not supported" });
  });

  test("a malformed body is a 400", async () => {
    const res = await app().request("/comment", post({ author: ME, nftContract: ME, tokenId: "1", text: "" }));
    expect(res.status).toBe(400);
  });

  test("a POP proof that isn't felts is a 400", async () => {
    const res = await app().request("/pop-claim", post({ claimer: ME, collection: ME, proof: ["not-a-felt"] }));
    expect(res.status).toBe(400);
  });

  test("a drop claim of 0 tokens is a 400 with the reason", async () => {
    const res = await app().request("/drop-claim", post({ claimer: ME, collection: ME, quantity: "0" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "quantity must be between 1 and 50" });
  });

  test("the old drop allowlist route is gone", async () => {
    const res = await app().request("/drop-allowlist", post({ owner: ME, collection: ME, addresses: [ME] }));
    expect(res.status).toBe(404);
  });

  test("an unknown wallet action is a 400", async () => {
    const res = await app().request("/wallet-manage", post({ owner: ME, action: "drain" }));
    expect(res.status).toBe(400);
  });

  test("a swap with both or neither amount is a 400 with the reason", async () => {
    const res = await app().request("/swap", post({ taker: ME, sellTokenAddress: ME, buyTokenAddress: ME }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Unsupported currency, or exactly one of sellAmountRaw/buyAmountRaw must be given" });
  });

  test("a funding transfer in an unaccepted token is a 400", async () => {
    const res = await app().request("/funding-transfer", post({ owner: ME, asset: "0x999", amountAtomic: "1" }));
    expect(res.status).toBe(400);
  });

  test("an unknown drop management action is a 400", async () => {
    const res = await app().request("/drop-manage", post({ owner: ME, collection: ME, action: "selfdestruct" }));
    expect(res.status).toBe(400);
  });

  test("adding a stamp without its collection is a 400", async () => {
    const res = await app().request("/passport-manage", post({ owner: ME, collection: ME, action: "add_stamp" }));
    expect(res.status).toBe(400);
  });

  test("an unknown passport action is a 400", async () => {
    const res = await app().request("/passport-manage", post({ owner: ME, collection: ME, action: "remove_stamp" }));
    expect(res.status).toBe(400);
  });

  test("POP issue without a recipient is a 400 with the reason", async () => {
    const res = await app().request("/pop-manage", post({ owner: ME, collection: ME, action: "issue" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "recipient is required" });
  });

  test("POP issue to an email reaches the builder, which refuses an email without a wallet", async () => {
    const res = await app().request("/pop-manage", post({ owner: ME, collection: ME, action: "issue", recipient: "ana@example.com" }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "This recipient has no wallet yet. Prepare it with /v1/business/provisioning first." });
  });

  test("POP issue to something that is neither an address nor an email is a 400", async () => {
    const res = await app().request("/pop-manage", post({ owner: ME, collection: ME, action: "issue", recipient: "ana" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid body");
  });

  test("a drop without a metadata folder is a 400 with the reason", async () => {
    const res = await app().request("/create-collection", post({
      owner: ME, name: "D", symbol: "D", service: "drop-collection", maxSupply: "10",
      terms: { startTime: 0, endTime: 0, price: "0", paymentToken: ME, maxPerWallet: "0" },
    }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "baseUri is required" });
  });
});

describe("a sponsorship request that carries the app's own build", () => {
  const TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
  const bid = { sponsor: ME, offerId: "7", amount: "1000000", paymentToken: TOKEN };

  test("is refused when the two transactions differ", async () => {
    const { calls } = await sdkIntent("sponsorship-bid")({ ...bid, amount: "9000000" });
    const res = await app().request("/sponsorship-bid", post({ ...bid, built: { calls } }));
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "The submitted build does not match the request", code: "intent_mismatch" });
  });
});
