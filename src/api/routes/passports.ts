import { Hono } from "hono";
import { Prisma, type Chain, type Passport } from "@prisma/client";
import { pageQuery } from "@medialane/sdk/contract";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import type { AppEnv } from "../../types/hono.js";
import { chainScope } from "../http/chain.js";
import { validated } from "../http/validate.js";

/**
 * Passports as the index knows them. Whether one is complete is the contract's answer (`is_complete`): these
 * counts are for showing, never for granting anything.
 */

type PassportRow = Passport & { collection: { name: string | null; symbol: string | null; description: string | null; image: string | null } };

const visible = { isHidden: false, deletedAt: null } as const;
const withCollection = { collection: { select: { name: true, symbol: true, description: true, image: true } } } as const;

const addressOf = (chain: Chain, raw: string): string | null => {
  try {
    return normalizeAddress(chain, raw);
  } catch {
    return null;
  }
};

interface Holding {
  tokenIds: Map<string, string>;
  stamps: Set<string>;
}

async function holdingOf(chain: Chain, owner: string, rows: PassportRow[]): Promise<Holding> {
  const passports = rows.map((r) => r.collectionAddress);
  const balances = await prisma.tokenBalance.findMany({
    where: { chain, owner, amount: { not: "0" }, contractAddress: { in: [...passports, ...rows.flatMap((r) => r.stamps)] } },
    select: { contractAddress: true, tokenId: true },
  });
  return {
    tokenIds: new Map(balances.map((b) => [b.contractAddress, b.tokenId])),
    stamps: new Set(balances.map((b) => b.contractAddress)),
  };
}

async function serialize(chain: Chain, rows: PassportRow[], holder: string | null) {
  const [stamps, holders, holding] = await Promise.all([
    prisma.collection.findMany({
      where: { chain, contractAddress: { in: [...new Set(rows.flatMap((r) => r.stamps))] }, ...visible },
      select: { contractAddress: true, name: true, image: true },
    }),
    prisma.tokenBalance.groupBy({
      by: ["contractAddress"],
      where: { chain, contractAddress: { in: rows.map((r) => r.collectionAddress) }, amount: { not: "0" } },
      _count: { _all: true },
    }),
    holder ? holdingOf(chain, holder, rows) : null,
  ]);
  const stampOf = new Map(stamps.map((s) => [s.contractAddress, s]));
  const holdersOf = new Map(holders.map((h) => [h.contractAddress, h._count._all]));
  return rows.map((row) => ({
    contractAddress: row.collectionAddress,
    organizer: row.organizer,
    ...row.collection,
    required: row.required,
    stamps: row.stamps.map((contractAddress) => {
      const { name = null, image = null } = stampOf.get(contractAddress) ?? {};
      return { contractAddress, name, image };
    }),
    holders: holdersOf.get(row.collectionAddress) ?? 0,
    createdBlock: row.createdBlock.toString(),
    ...(holding && {
      held: row.stamps.filter((s) => holding.stamps.has(s)),
      tokenId: holding.tokenIds.get(row.collectionAddress) ?? null,
    }),
  }));
}

const passports = new Hono<AppEnv>();

passports.get("/", chainScope(), validated("query", pageQuery({ defaultLimit: 24 })), async (c) => {
  const chain = c.get("chain");
  const { page, limit } = c.req.valid("query");
  const name = c.req.query("query")?.trim().slice(0, 100);
  const where: Prisma.PassportWhereInput = {
    chain,
    collection: { ...visible, ...(name && { name: { contains: name, mode: "insensitive" as const } }) },
  };

  const organizerRaw = c.req.query("organizer");
  const holderRaw = c.req.query("holder");
  const organizer = organizerRaw ? addressOf(chain, organizerRaw) : null;
  const holder = holderRaw ? addressOf(chain, holderRaw) : null;
  if ((organizerRaw && !organizer) || (holderRaw && !holder)) return c.json({ error: "Invalid address" }, 400);
  if (organizer) where.organizer = organizer;
  if (holder) {
    const held = await prisma.$queryRaw<{ address: string }[]>`
      SELECT p."collectionAddress" AS "address" FROM "Passport" p
      JOIN "TokenBalance" b ON b."chain" = p."chain" AND b."contractAddress" = p."collectionAddress"
      WHERE p."chain" = ${chain}::"Chain" AND b."owner" = ${holder} AND b."amount" <> '0'
    `;
    where.collectionAddress = { in: held.map((h) => h.address) };
  }

  const [rows, total] = await Promise.all([
    prisma.passport.findMany({
      where,
      orderBy: [{ createdBlock: "desc" }, { collectionAddress: "asc" }],
      skip: (page - 1) * limit,
      take: limit,
      include: withCollection,
    }),
    prisma.passport.count({ where }),
  ]);
  return c.json({ data: await serialize(chain, rows, holder), meta: { page, limit, total } });
});

passports.get("/:contract", chainScope(), async (c) => {
  const chain = c.get("chain");
  const collectionAddress = addressOf(chain, c.req.param("contract"));
  const holderRaw = c.req.query("holder");
  const holder = holderRaw ? addressOf(chain, holderRaw) : null;
  if (!collectionAddress || (holderRaw && !holder)) return c.json({ error: "Invalid address" }, 400);
  const row = await prisma.passport.findFirst({ where: { chain, collectionAddress, collection: visible }, include: withCollection });
  if (!row) return c.json({ error: "Passport not found" }, 404);
  const [data] = await serialize(chain, [row], holder);
  return c.json({ data });
});

passports.get("/:contract/holders", chainScope(), validated("query", pageQuery({ defaultLimit: 50 })), async (c) => {
  const chain = c.get("chain");
  const collectionAddress = addressOf(chain, c.req.param("contract"));
  if (!collectionAddress) return c.json({ error: "Invalid address" }, 400);
  const { page, limit } = c.req.valid("query");
  const row = await prisma.passport.findFirst({
    where: { chain, collectionAddress, collection: visible },
    select: { required: true, stamps: true },
  });
  if (!row) return c.json({ error: "Passport not found" }, 404);

  const [holders, [counts]] = await Promise.all([
    prisma.$queryRaw<{ address: string; tokenId: string; held: number }[]>`
      SELECT b."owner" AS "address", b."tokenId", COUNT(DISTINCT s."contractAddress")::int AS "held"
      FROM "TokenBalance" b
      LEFT JOIN "TokenBalance" s
        ON s."chain" = b."chain" AND s."owner" = b."owner" AND s."amount" <> '0' AND s."contractAddress" = ANY(${row.stamps})
      WHERE b."chain" = ${chain}::"Chain" AND b."contractAddress" = ${collectionAddress} AND b."amount" <> '0'
      GROUP BY b."owner", b."tokenId"
      ORDER BY "held" DESC, "address" ASC
      LIMIT ${limit} OFFSET ${(page - 1) * limit}
    `,
    prisma.$queryRaw<{ total: number; complete: number }[]>`
      SELECT COUNT(*)::int AS "total", COUNT(*) FILTER (WHERE "held" >= ${row.required})::int AS "complete" FROM (
        SELECT COUNT(DISTINCT s."contractAddress") AS "held"
        FROM "TokenBalance" b
        LEFT JOIN "TokenBalance" s
          ON s."chain" = b."chain" AND s."owner" = b."owner" AND s."amount" <> '0' AND s."contractAddress" = ANY(${row.stamps})
        WHERE b."chain" = ${chain}::"Chain" AND b."contractAddress" = ${collectionAddress} AND b."amount" <> '0'
        GROUP BY b."owner", b."tokenId"
      ) h
    `,
  ]);
  return c.json({ data: holders.map((h) => ({ ...h, complete: h.held >= row.required })), meta: { page, limit, ...counts } });
});

export default passports;
