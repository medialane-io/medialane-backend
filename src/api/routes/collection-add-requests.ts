import type { Hono } from "hono";
import type { PrismaClient, TokenStandard } from "@prisma/client";
import { z } from "zod";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { chainCallAt } from "../../chainRead/call.js";
import { detectStandard } from "../../chainRead/collectionInfo.js";
import { identityAuthWalletOptional } from "../middleware/identityAuth.js";
import { validated } from "../http/validate.js";

export type AddRequestOutcome = "INDEXED" | "REQUESTED" | "NOT_NFT";

export interface AddRequestDeps {
  db: Pick<PrismaClient, "collection" | "collectionAddRequest">;
  detect: (contractAddress: string) => Promise<TokenStandard | null>;
}

export async function requestCollectionAdd(deps: AddRequestDeps, contractAddress: string): Promise<AddRequestOutcome> {
  const key = { chain: "STARKNET" as const, contractAddress };
  if (await deps.db.collection.findUnique({ where: { chain_contractAddress: key }, select: { id: true } })) return "INDEXED";

  const standard = await deps.detect(contractAddress);
  if (!standard) return "NOT_NFT";

  await deps.db.collectionAddRequest.upsert({
    where: { chain_contractAddress: key },
    create: { ...key, standard },
    update: { requestCount: { increment: 1 }, standard },
  });
  return "REQUESTED";
}

const productionDeps: AddRequestDeps = {
  db: prisma,
  detect: (contractAddress) => detectStandard(chainCallAt("latest"), contractAddress),
};

const addRequestBody = z.object({ contractAddress: z.string() });

export function registerCollectionAddRequestRoutes(collections: Hono) {
  collections.post(
    "/add-request",
    identityAuthWalletOptional,
    validated("json", addRequestBody, { message: "contractAddress is required" }),
    async (c) => {
      let contractAddress: string;
      try {
        contractAddress = normalizeAddress("STARKNET", c.req.valid("json").contractAddress);
      } catch {
        return c.json({ error: "Invalid contractAddress" }, 400);
      }
      const status = await requestCollectionAdd(productionDeps, contractAddress);
      if (status === "NOT_NFT") return c.json({ error: "Not an NFT contract", code: "not_nft" }, 400);
      return c.json({ data: { status } });
    },
  );
}
