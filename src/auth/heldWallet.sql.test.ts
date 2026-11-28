import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;
const OLD = "0x0000000000000000000000000000000000000000000000000000000000000aaa";
const NEW = "0x0000000000000000000000000000000000000000000000000000000000000bbb";

describe.skipIf(!databaseUrl)("which wallets an account holds", () => {
  let prisma: PrismaClient;
  let wallets: typeof import("./heldWallet.js");
  const appId = "MEDIALANE_IO";
  let mine = "";
  let other = "";

  beforeAll(async () => {
    prisma = (await import("../db/client.js")).default;
    wallets = await import("./heldWallet.js");
    await prisma.app.upsert({ where: { id: appId }, create: { id: appId, name: "Medialane" }, update: {} });
    const create = (publicId: string) => prisma.account.create({ data: { publicId, status: "ACTIVE" }, select: { id: true } });
    mine = (await create("held-wallet-mine")).id;
    other = (await create("held-wallet-other")).id;
    const link = (accountId: string, address: string, status: "ACTIVE" | "INACTIVE") =>
      prisma.identity.create({ data: { accountId, appId, scheme: "wallet", chain: "STARKNET", address, status } });
    await link(mine, OLD, "INACTIVE");
    await link(mine, NEW, "ACTIVE");
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  test("its history includes a wallet it no longer uses, and no other account's", async () => {
    expect((await wallets.walletInHistory(mine, "0xaaa"))?.address).toBe(OLD);
    expect(await wallets.walletInHistory(other, OLD)).toBeNull();
  });

  test("only the wallet in use counts as current", async () => {
    expect((await wallets.currentWalletOf(mine))?.address).toBe(NEW);
    expect(await wallets.currentHolderAmong(OLD, [mine])).toBeNull();
    expect((await wallets.currentHolderAmong("0xbbb", [undefined, other, mine]))?.address).toBe(NEW);
  });
});
