import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("registered apps", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = (await import("./client.js")).default;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  test("GIFTNFT is a registered app named GiftNFT", async () => {
    const app = await prisma.app.findUnique({ where: { id: "GIFTNFT" }, select: { name: true } });
    expect(app).toEqual({ name: "GiftNFT" });
  });
});
