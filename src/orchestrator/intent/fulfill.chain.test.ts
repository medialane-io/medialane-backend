import { describe, expect, mock, test } from "bun:test";

let row: Record<string, unknown> | null = null;
let onchain: Record<string, unknown> = {};
let fact: Record<string, unknown> = {};
const reads: unknown[][] = [];
const fetched: string[] = [];

mock.module("../../db/client.js", () => ({
  default: { order: { findUnique: async () => row } },
}));
mock.module("../../chainRead/ownership.js", () => ({
  readOwnership: async (keys: unknown[]) => {
    reads.push(keys);
    return [fact];
  },
}));
mock.module("../../mirror/handlers/orderCreated.js", () => ({
  fetchOrderDetails721: async () => {
    fetched.push("ERC721");
    return onchain;
  },
  fetchOrderDetails1155: async () => {
    fetched.push("ERC1155");
    return onchain;
  },
}));

const { buildFulfillOrderIntent, buildCancelOrderIntent } = await import("./marketplace.js");
const { IntentRefusal } = await import("./refusal.js");

const ALICE = "0x" + "a".repeat(63) + "1";
const USDC = "0x" + "c".repeat(64);
const NFT = "0x" + "e".repeat(64);
const UNAVAILABLE = "This order is no longer available.";
const FEWER = "This order has fewer items left than requested.";
const NO_LONGER = "This listing is no longer available because the seller no longer owns this item.";
const LACKS = "The seller no longer has enough of this item to complete this purchase.";
const later = BigInt(Math.floor(Date.now() / 1000) + 3600);

const listing721 = {
  offerer: ALICE,
  offerItemType: "ERC721",
  offerToken: NFT,
  offerIdentifier: "5",
  offerAmount: "1",
  considerationItemType: "ERC20",
  considerationToken: USDC,
  considerationIdentifier: "0",
  considerationAmount: "1000",
  considerationRecipient: ALICE,
  royaltyMaxBps: "0",
  startTime: 0n,
  endTime: later,
  status: "active",
};
const listing1155 = { ...listing721, offerItemType: "ERC1155", remainingAmount: "5" };
const offer721 = {
  ...listing721,
  offerItemType: "ERC20",
  offerToken: USDC,
  offerIdentifier: "0",
  offerAmount: "1000",
  considerationItemType: "ERC721",
  considerationToken: NFT,
  considerationIdentifier: "5",
  considerationAmount: "1",
};

const body = (extra: object = {}) => ({ fulfiller: "0xbob", orderHash: "0xabc", ...extra }) as never;

function given(order: typeof listing721 | typeof listing1155, holding: Record<string, unknown> = {}) {
  onchain = order;
  row = { offerItemType: order.offerItemType, considerationItemType: order.considerationItemType };
  fact = holding;
  reads.length = 0;
  fetched.length = 0;
}

const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e);

describe("buildFulfillOrderIntent reads the order from chain", () => {
  test("refuses an order the index does not know", async () => {
    given(listing721);
    row = null;
    const err = await refusal(buildFulfillOrderIntent(body()));
    expect(err).toBeInstanceOf(IntentRefusal);
    expect(err.reason).toBe(UNAVAILABLE);
  });

  test("refuses an order already filled on chain", async () => {
    given({ ...listing721, status: "fulfilled" });
    expect((await refusal(buildFulfillOrderIntent(body()))).reason).toBe(UNAVAILABLE);
  });

  test("refuses an order cancelled on chain", async () => {
    given({ ...listing721, status: "cancelled" });
    expect((await refusal(buildFulfillOrderIntent(body()))).reason).toBe(UNAVAILABLE);
  });

  test("refuses an expired order", async () => {
    given({ ...listing721, endTime: 1n }, { standard: "ERC721", owner: ALICE });
    expect((await refusal(buildFulfillOrderIntent(body()))).reason).toBe(UNAVAILABLE);
  });

  test("prices the purchase from the chain terms", async () => {
    given(listing721, { standard: "ERC721", owner: ALICE });
    const { calls } = await buildFulfillOrderIntent(body());
    expect(fetched).toEqual(["ERC721"]);
    const approve = calls.find((c) => c.entrypoint === "approve");
    expect(approve?.contractAddress).toBe(USDC);
    expect((approve?.calldata as string[]).slice(1)).toEqual(["1000", "0"]);
    expect(calls.map((c) => c.entrypoint)).toContain("fulfill_order");
  });

  test("ERC-1155: reads the ERC-1155 marketplace and refuses more than remains", async () => {
    given(listing1155, { standard: "ERC1155", amount: 10n });
    expect((await refusal(buildFulfillOrderIntent(body({ quantity: "6" })))).reason).toBe(FEWER);
    expect(fetched).toEqual(["ERC1155"]);
  });
});

describe("buildFulfillOrderIntent seller ownership", () => {
  test("refuses when another account now holds the token", async () => {
    given(listing721, { standard: "ERC721", owner: "0xbob" });
    const err = await refusal(buildFulfillOrderIntent(body()));
    expect(err.reason).toBe(NO_LONGER);
    expect(reads[0]).toEqual([{ standard: "ERC721", contractAddress: NFT, tokenId: "5" }]);
  });

  test("refuses when nobody holds the token", async () => {
    given(listing721, { standard: "ERC721", owner: null });
    expect((await refusal(buildFulfillOrderIntent(body()))).reason).toBe(NO_LONGER);
  });

  test("ERC-1155: refuses when the seller holds none", async () => {
    given(listing1155, { standard: "ERC1155", amount: 0n });
    expect((await refusal(buildFulfillOrderIntent(body({ quantity: "2" })))).reason).toBe(NO_LONGER);
  });

  test("ERC-1155: refuses when the seller holds fewer than the quantity bought", async () => {
    given(listing1155, { standard: "ERC1155", amount: 1n });
    expect((await refusal(buildFulfillOrderIntent(body({ quantity: "2" })))).reason).toBe(LACKS);
    expect(reads[0]).toEqual([{ standard: "ERC1155", contractAddress: NFT, tokenId: "5", owner: ALICE }]);
  });

  test("ERC-1155: builds the purchase when the seller holds enough", async () => {
    given(listing1155, { standard: "ERC1155", amount: 2n });
    const { calls } = await buildFulfillOrderIntent(body({ quantity: "2" }));
    expect(calls.map((c) => c.entrypoint)).toContain("fulfill_order");
  });

  test("does not read ownership when accepting an offer", async () => {
    given(offer721);
    const { calls } = await buildFulfillOrderIntent(body());
    expect(reads).toHaveLength(0);
    expect(calls.map((c) => c.entrypoint)).toEqual(["approve", "fulfill_order"]);
  });
});

describe("buildCancelOrderIntent", () => {
  test("refuses an order that is no longer open on chain", async () => {
    given({ ...listing721, status: "fulfilled" });
    const err = await refusal(buildCancelOrderIntent({ offerer: ALICE, orderHash: "0xabc" } as never));
    expect(err.reason).toBe(UNAVAILABLE);
  });
});
