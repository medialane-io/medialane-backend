import { describe, expect, test } from "bun:test";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { SALE_ORDER_WHERE } from "./orderSale.js";
import { tokenHistory } from "./tokenHistory.js";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute));
const asset = { chain: "STARKNET" as const, contract: "0xc", tokenId: "1" };

function fakeDb(rows: { transfers: number; orders: number; fills: number }) {
  const wheres: Record<string, unknown> = {};
  const table = (name: string, all: Array<{ createdAt: Date }>) => ({
    findMany: async (args: { where: unknown; take?: number; select?: unknown }) => {
      if (!args.select) wheres[name] = args.where;
      return [...all].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, args.take);
    },
    count: async () => all.length,
  });
  const make = <T>(n: number, row: (i: number) => T) => Array.from({ length: n }, (_, i) => row(i));
  const db = {
    transfer: table("transfer", make(rows.transfers, (i) => ({ fromAddress: i === 0 ? ZERO_ADDRESS : "0xa", toAddress: "0xb", amount: "1", blockNumber: BigInt(i), txHash: `0xt${i}`, createdAt: at(i * 3) }))),
    order: table("order", make(rows.orders, (i) => ({ status: i % 2 ? "CANCELLED" : "ACTIVE", offerItemType: "ERC721", orderHash: `0xo${i}`, priceRaw: "1", priceFormatted: "1", currencySymbol: "STRK", offerer: "0xa", fulfiller: null, createdTxHash: `0xoc${i}`, createdAt: at(i * 3 + 1) }))),
    orderFill: table("orderFill", make(rows.fills, (i) => ({ orderHash: `0xf${i}`, priceRaw: "1", priceFormatted: "1", currencySymbol: "STRK", fulfiller: "0xb", quantity: "1", txHash: `0xs${i}`, createdAt: at(i * 3 + 2) }))),
  };
  return { db: db as never, wheres };
}

describe("an asset's history", () => {
  test("pages through every event once, newest first, with the full count", async () => {
    const { db } = fakeDb({ transfers: 30, orders: 30, fills: 30 });
    const pages = await Promise.all([0, 20, 40, 60, 80].map((skip) => tokenHistory(db, asset, { skip, limit: 20 })));
    const all = pages.flatMap((p) => p.data);
    expect(pages.map((p) => p.data.length)).toEqual([20, 20, 20, 20, 10]);
    expect(pages.every((p) => p.total === 90)).toBe(true);
    expect(new Set(all.map((e) => e.txHash)).size).toBe(90);
    const times = all.map((e) => e.timestamp.getTime());
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(all.at(-1)?.type).toBe("mint");
  });

  test("a sale is one event: its transfer and its filled order are left out", async () => {
    const { db, wheres } = fakeDb({ transfers: 1, orders: 1, fills: 2 });
    await tokenHistory(db, asset, { skip: 0, limit: 20 });
    expect(wheres.transfer).toMatchObject({ txHash: { notIn: ["0xs1", "0xs0"] } });
    expect(wheres.order).toMatchObject({ NOT: [SALE_ORDER_WHERE] });
  });
});
