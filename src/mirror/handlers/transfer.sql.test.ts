import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";
import { ZERO_ADDRESS } from "../../config/constants.js";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("transfer handlers against Postgres", () => {
  let prisma: PrismaClient;
  const contract = `0xba1${Date.now().toString(16)}`;
  const where = { chain: "STARKNET" as const, contractAddress: contract };

  beforeAll(async () => {
    prisma = (await import("../../db/client.js")).default;
    await prisma.collection.create({ data: { ...where, standard: "ERC1155", service: "test", startBlock: 1n } });
  });

  afterAll(async () => {
    await prisma.transfer.deleteMany({ where });
    await prisma.tokenBalance.deleteMany({ where });
    await prisma.token.deleteMany({ where });
    await prisma.collection.deleteMany({ where });
    await prisma.$disconnect();
  });

  const balanceRows = () => prisma.tokenBalance.count({ where });
  const transferRows = () => prisma.transfer.count({ where });

  const single = (from: string, to: string, amount: string, logIndex: number) => ({
    type: "TransferSingle" as const,
    contractAddress: contract,
    operator: from,
    from,
    to,
    tokenId: "1",
    amount,
    blockNumber: 1n,
    txHash: `0x${logIndex}`,
    logIndex,
  });

  test("transfer handlers record the movement and leave ownership to the ownership writer", async () => {
    const { writeTransfers } = await import("./transfer.js");
    await writeTransfers(prisma, "STARKNET", [single(ZERO_ADDRESS, "0xa", "5", 1)]);
    await writeTransfers(prisma, "STARKNET", [single("0xa", "0xb", "2", 2)]);
    expect(await transferRows()).toBe(2);
    expect(await balanceRows()).toBe(0);
  });

  test("replaying the same transfer records it once", async () => {
    const { writeTransfers } = await import("./transfer.js");
    await writeTransfers(prisma, "STARKNET", [single("0xb", "0xc", "1", 5)]);
    await writeTransfers(prisma, "STARKNET", [single("0xb", "0xc", "1", 5)]);
    expect(await prisma.transfer.count({ where: { ...where, txHash: "0x5" } })).toBe(1);
  });

  test("the same movement twice in one batch is recorded once", async () => {
    const { writeTransfers } = await import("./transfer.js");
    await writeTransfers(prisma, "STARKNET", [single("0xc", "0xd", "1", 6), single("0xc", "0xd", "1", 6)]);
    expect(await prisma.transfer.count({ where: { ...where, txHash: "0x6" } })).toBe(1);
  });

  test("a movement already stored under another log index is not recorded again", async () => {
    const { writeTransfers } = await import("./transfer.js");
    await writeTransfers(prisma, "STARKNET", [single("0xd", "0xe", "1", 7)]);
    await writeTransfers(prisma, "STARKNET", [{ ...single("0xd", "0xe", "1", 7), logIndex: 70 }]);
    expect(await prisma.transfer.count({ where: { ...where, txHash: "0x7" } })).toBe(1);
  });

  test("a batch records every token, its new collection and each movement", async () => {
    const { writeTransfers } = await import("./transfer.js");
    const { normalizeAddress } = await import("../../utils/starknet.js");
    const fresh = normalizeAddress("STARKNET", `0xba2${Date.now().toString(16)}`);
    const scope = { chain: "STARKNET" as const, contractAddress: fresh };
    try {
      await writeTransfers(prisma, "STARKNET", [
        { type: "Transfer", contractAddress: fresh, from: ZERO_ADDRESS, to: "0xa", tokenId: "1", blockNumber: 9n, txHash: "0x90", logIndex: 0 },
        { type: "Transfer", contractAddress: fresh, from: ZERO_ADDRESS, to: "0xa", tokenId: "2", blockNumber: 10n, txHash: "0x90", logIndex: 1 },
        {
          type: "TransferBatch", contractAddress: contract, operator: "0xa", from: "0xa", to: "0xb",
          transfers: [{ tokenId: "7", amount: "1" }, { tokenId: "8", amount: "2" }], blockNumber: 9n, txHash: "0x91", logIndex: 3,
        },
      ]);
      const collection = await prisma.collection.findFirst({ where: scope });
      expect(collection?.service).toBe("external-erc721");
      expect(collection?.startBlock).toBe(9n);
      expect(await prisma.token.count({ where: scope })).toBe(2);
      expect(await prisma.transfer.count({ where: scope })).toBe(2);
      expect(await prisma.token.count({ where: { ...where, tokenId: { in: ["7", "8"] } } })).toBe(2);
      expect(
        (await prisma.transfer.findMany({ where: { ...where, txHash: "0x91" }, orderBy: { logIndex: "asc" } })).map((t) => t.logIndex),
      ).toEqual([30000, 30001]);
    } finally {
      await prisma.transfer.deleteMany({ where: scope });
      await prisma.token.deleteMany({ where: scope });
      await prisma.collection.deleteMany({ where: scope });
    }
  });
});
