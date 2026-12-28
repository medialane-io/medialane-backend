import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { renderError } from "../http/errors.js";
import type { AppEnv } from "../../types/hono.js";
import * as txVerifier from "../../utils/txVerifier.js";
import * as parser from "../../mirror/parser.js";

const CREATOR = "0x" + "a".repeat(64);
const REQUESTER = "0x" + "b".repeat(64);
const STRANGER = "0x" + "c".repeat(64);
const ORIGINAL = "0x" + "1".repeat(64);
const REMIX = "0x" + "2".repeat(64);
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const DAY = 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;
const openLicense = [
  { trait_type: "License", value: "CC BY" },
  { trait_type: "License Price", value: "0.5 STRK" },
  { trait_type: "Commercial Use", value: "Yes" },
  { trait_type: "Derivatives", value: "No" },
  { trait_type: "Royalty", value: "7%" },
];

const world = {
  token: null as Row | null,
  holder: null as string | null,
  existing: null as Row | null,
  offer: null as Row | null,
  minted: true,
  confirmed: true,
  created: [] as Row[],
  updated: [] as Row[],
  listed: [] as Row[],
};

const stored = (data: Row): Row => ({
  id: "offer-1", message: null, royaltyPct: null, approvedCollection: null, remixContract: null, remixTokenId: null, orderHash: null,
  requesterAddress: null, createdAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"), ...data,
});

const remixOffer = {
  findFirst: async (args: { where: Row }) => {
    world.listed.push(args);
    return world.existing;
  },
  findUnique: async () => world.offer,
  findMany: async (args: Row) => (world.listed.push(args), world.offer ? [world.offer] : []),
  count: async () => 21,
  create: async ({ data }: { data: Row }) => (world.created.push(data), stored(data)),
  update: async ({ data }: { data: Row }) => (world.updated.push(data), { ...world.offer, ...data }),
};
const db = {
  remixOffer,
  token: { findFirst: async () => world.token },
  tokenBalance: {
    findFirst: async ({ where }: { where: Row }) =>
      world.holder && (!where.owner || where.owner === world.holder) ? { id: "b1", owner: world.holder } : null,
  },
  identity: { findUnique: async () => null },
  $transaction: async (run: (tx: unknown) => unknown) => run(db),
};
mock.module("../../db/client.js", () => ({ default: db }));
mock.module("../../utils/txVerifier.js", () => ({
  ...txVerifier,
  verifyTransactionSucceeded: async () => ({ status: world.confirmed ? "CONFIRMED" : "FAILED" }),
  fetchReceiptEvents: async () => [],
}));
mock.module("../../mirror/parser.js", () => ({ ...parser, findTransferTo: () => (world.minted ? {} : null) }));

const { default: routes } = await import("./remix-offers.js");
const remixOffers = new Hono<AppEnv>().route("/", routes).onError(renderError);
const { issueToken } = await import("../../utils/siwsToken.js");

async function call(method: "GET" | "POST", path: string, wallet: string, body?: unknown) {
  const res = await remixOffers.request(`${path}${path.includes("?") ? "&" : "?"}chain=STARKNET`, {
    method,
    headers: { authorization: `Bearer ${issueToken("STARKNET", wallet)}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as { error?: string; data: Row; meta?: Row } };
}
const daysAway = (date: unknown) => Math.round(((date as Date).getTime() - Date.now()) / DAY);
const pending = (over: Row = {}) =>
  stored({
    status: "PENDING", originalContract: ORIGINAL, originalTokenId: "7", creatorAddress: CREATOR, requesterAddress: REQUESTER,
    proposedPrice: "1000", proposedCurrency: STRK, licenseType: "CC BY", commercial: false, derivatives: true,
    expiresAt: new Date("2099-01-01T00:00:00Z"), ...over,
  });

beforeEach(() => {
  Object.assign(world, {
    token: { id: "t1", attributes: openLicense }, holder: CREATOR, existing: null, offer: null, minted: true, confirmed: true,
    created: [], updated: [], listed: [],
  });
});

describe("proposing terms", () => {
  const proposal = { originalContract: ORIGINAL, originalTokenId: "7", proposedPrice: "2500", proposedCurrency: STRK, licenseType: "CC BY", message: "hello" };

  test("records the offer for the token's holder", async () => {
    const res = await call("POST", "/", REQUESTER, proposal);
    expect(res.status).toBe(201);
    const { expiresAt, ...data } = world.created[0]!;
    expect(data).toEqual({
      status: "PENDING", originalContract: ORIGINAL, originalTokenId: "7", creatorAddress: CREATOR, requesterAddress: REQUESTER, message: "hello",
      proposedPrice: "2500", proposedCurrency: STRK, licenseType: "CC BY", commercial: false, derivatives: true, royaltyPct: undefined,
    });
    expect(daysAway(expiresAt)).toBe(7);
    expect(res.body.data.price).toEqual({ raw: "2500", formatted: "0.000000000000002500", currency: "STRK", decimals: 18 });
    expect(res.body.data.message).toBe("hello");
  });

  test("an offer without a currency stores none and shows no price", async () => {
    const res = await call("POST", "/", REQUESTER, { ...proposal, proposedCurrency: undefined, expiresInDays: 3 });
    expect(world.created[0]!.proposedCurrency).toBe("");
    expect(daysAway(world.created[0]!.expiresAt)).toBe(3);
    expect(res.body.data.price).toBeUndefined();
  });

  test("is refused with a reason", async () => {
    world.token = null;
    expect(await call("POST", "/", REQUESTER, proposal)).toEqual({ status: 404, body: { error: "Token not found or not yet indexed" } as never });
    world.token = { id: "t1" };
    world.holder = null;
    expect(await call("POST", "/", REQUESTER, proposal)).toEqual({ status: 422, body: { error: "Token owner unknown" } as never });
    world.holder = CREATOR;
    expect(await call("POST", "/", CREATOR, proposal)).toEqual({ status: 400, body: { error: "Use the self-remix endpoint for your own tokens" } as never });
    world.existing = pending();
    expect(await call("POST", "/", REQUESTER, proposal)).toEqual({ status: 409, body: { error: "Active offer already exists" } as never });
    expect(world.created).toEqual([]);
  });

  test("an open offer by the same person for the same token counts as active", async () => {
    await call("POST", "/", REQUESTER, proposal);
    expect(world.listed[0]!.where).toEqual({
      originalContract: ORIGINAL, originalTokenId: "7", requesterAddress: REQUESTER, status: { in: ["PENDING", "AUTO_PENDING", "APPROVED"] },
    });
  });
});

describe("taking the token's open license", () => {
  const ask = { originalContract: ORIGINAL, originalTokenId: "7" };

  test("records the terms written on the token", async () => {
    const res = await call("POST", "/auto", REQUESTER, ask);
    expect(res.status).toBe(201);
    const { expiresAt, ...data } = world.created[0]!;
    expect(data).toEqual({
      status: "AUTO_PENDING", originalContract: ORIGINAL, originalTokenId: "7", creatorAddress: CREATOR, requesterAddress: REQUESTER,
      proposedPrice: "500000000000000000", proposedCurrency: STRK, licenseType: "CC BY", commercial: true, derivatives: false, royaltyPct: 7,
    });
    expect(daysAway(expiresAt)).toBe(7);
  });

  test("terms left out mean non-commercial, derivatives allowed and no royalty", async () => {
    world.token = { attributes: openLicense.slice(0, 2) };
    await call("POST", "/auto", REQUESTER, ask);
    expect(world.created[0]).toMatchObject({ commercial: false, derivatives: true, royaltyPct: undefined });
  });

  test("is refused with a reason", async () => {
    const refused = async (attributes: unknown) => {
      world.token = { attributes };
      const res = await call("POST", "/auto", REQUESTER, ask);
      return [res.status, res.body.error];
    };
    expect(await refused(undefined)).toEqual([422, "Token has no metadata attributes"]);
    expect(await refused([{ trait_type: "License", value: "All Rights Reserved" }])).toEqual([422, "Token does not have an open license"]);
    expect(await refused(openLicense.slice(0, 1))).toEqual([422, "Token has no License Price attribute"]);
    expect(await refused([openLicense[0], { trait_type: "License Price", value: "free" }])).toEqual([
      422, 'Invalid License Price format: "free". Expected "<amount> <SYMBOL>" e.g. "0.5 STRK"',
    ]);
    world.token = null;
    expect((await call("POST", "/auto", REQUESTER, ask)).status).toBe(422);
    world.token = { attributes: openLicense };
    expect(await call("POST", "/auto", CREATOR, ask)).toEqual({ status: 400, body: { error: "You own this token; use the self-remix endpoint" } as never });
    world.holder = null;
    expect(await call("POST", "/auto", REQUESTER, ask)).toEqual({ status: 422, body: { error: "Token owner unknown" } as never });
    world.holder = CREATOR;
    world.existing = pending();
    expect((await call("POST", "/auto", REQUESTER, ask)).status).toBe(409);
    expect(world.created).toEqual([]);
  });
});

describe("recording a remix of your own token", () => {
  const link = { originalContract: ORIGINAL, originalTokenId: "7", remixContract: REMIX, remixTokenId: "5", txHash: "0xabc", licenseType: "CC BY" };

  test("records it once the mint is seen onchain", async () => {
    const res = await call("POST", "/self/confirm", CREATOR, link);
    expect(res.status).toBe(201);
    const { expiresAt, ...data } = world.created[0]!;
    expect(data).toEqual({
      status: "SELF_MINTED", originalContract: ORIGINAL, originalTokenId: "7", creatorAddress: CREATOR, proposedPrice: "0",
      proposedCurrency: "0x" + "0".repeat(64), licenseType: "CC BY", commercial: false, derivatives: true, royaltyPct: undefined,
      remixContract: REMIX, remixTokenId: "5",
    });
    expect(daysAway(expiresAt)).toBe(365);
  });

  test("is refused with a reason", async () => {
    expect(await call("POST", "/self/confirm", STRANGER, link)).toEqual({ status: 403, body: { error: "You do not own this token" } as never });
    world.token = null;
    expect(await call("POST", "/self/confirm", STRANGER, link)).toEqual({ status: 404, body: { error: "Token not found" } as never });
    world.confirmed = false;
    expect(await call("POST", "/self/confirm", CREATOR, link)).toEqual({
      status: 400, body: { error: "That mint could not be verified onchain. Please try again." } as never,
    });
    world.confirmed = true;
    world.minted = false;
    expect(await call("POST", "/self/confirm", CREATOR, link)).toEqual({
      status: 400, body: { error: "Transaction does not show this token minted to your wallet on the claimed remix contract" } as never,
    });
    expect(world.created).toEqual([]);
  });
});

describe("answering and extending an offer", () => {
  test("the creator rejects", async () => {
    world.offer = pending();
    const res = await call("POST", "/offer-1/reject", CREATOR);
    expect([res.status, res.body.data.status]).toEqual([200, "REJECTED"]);
    expect(world.updated).toEqual([{ status: "REJECTED" }]);
  });

  test("the requester extends from the current end, or from now when it has passed", async () => {
    world.offer = pending();
    expect((await call("POST", "/offer-1/extend", REQUESTER, { days: 2 })).status).toBe(200);
    expect(world.updated[0]).toEqual({ expiresAt: new Date("2099-01-03T00:00:00Z") });
    world.offer = pending({ expiresAt: new Date("2020-01-01T00:00:00Z") });
    await call("POST", "/offer-1/extend", REQUESTER, { days: 2 });
    expect(daysAway(world.updated[1]!.expiresAt)).toBe(2);
  });

  test("is refused with a reason", async () => {
    expect(await call("POST", "/offer-1/reject", CREATOR)).toEqual({ status: 404, body: { error: "Offer not found" } as never });
    world.offer = pending();
    expect(await call("POST", "/offer-1/reject", REQUESTER)).toEqual({ status: 403, body: { error: "Only the creator can reject this offer" } as never });
    expect(await call("POST", "/offer-1/extend", CREATOR, { days: 2 })).toEqual({
      status: 403, body: { error: "Only the requester can extend this offer" } as never,
    });
    for (const days of [0, 31, "x", undefined]) {
      expect(await call("POST", "/offer-1/extend", REQUESTER, { days })).toEqual({ status: 400, body: { error: "days must be between 1 and 30" } as never });
    }
    world.offer = pending({ status: "APPROVED" });
    expect(await call("POST", "/offer-1/reject", CREATOR)).toEqual({ status: 409, body: { error: "Cannot reject offer with status APPROVED" } as never });
    expect(world.updated).toEqual([]);
  });
});

describe("listing offers", () => {
  test("a creator sees offers received, a requester offers sent, a page at a time", async () => {
    world.offer = pending();
    const received = await call("GET", "/", CREATOR);
    expect(received.body.meta).toEqual({ page: 1, limit: 20, total: 21 });
    expect(world.listed[0]).toEqual({ where: { creatorAddress: CREATOR }, orderBy: { createdAt: "desc" }, skip: 0, take: 20 });
    await call("GET", "/?role=requester&status=PENDING&page=3&limit=5", REQUESTER);
    expect(world.listed[1]).toEqual({ where: { requesterAddress: REQUESTER, status: "PENDING" }, orderBy: { createdAt: "desc" }, skip: 10, take: 5 });
  });
});
