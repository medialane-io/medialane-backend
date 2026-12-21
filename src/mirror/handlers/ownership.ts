import type { Chain, Prisma } from "@prisma/client";
import type { OwnershipFact } from "../../chainRead/ownership.js";

type Db = Pick<Prisma.TransactionClient, "$executeRaw">;

// What a fact removes from TokenBalance before its amount, if any, is written:
// "others" drops every holder but the fact's owner (erc721 with an owner),
// "all" drops every holder (erc721 with none), "owner" drops that one holder (erc1155 at zero).
type Removal = "others" | "all" | "owner";

interface Plan {
  removals: { contractAddress: string; tokenId: string; owner: string; mode: Removal }[];
  amounts: { contractAddress: string; tokenId: string; owner: string; amount: string }[];
}

function keyOf(fact: OwnershipFact): string {
  return fact.standard === "ERC721"
    ? `721:${fact.contractAddress}:${fact.tokenId}`
    : `1155:${fact.contractAddress}:${fact.tokenId}:${fact.owner}`;
}

export function planOwnership(facts: OwnershipFact[]): Plan {
  const latest = new Map<string, OwnershipFact>();
  for (const fact of facts) {
    const key = keyOf(fact);
    latest.delete(key);
    latest.set(key, fact);
  }

  const plan: Plan = { removals: [], amounts: [] };
  for (const fact of latest.values()) {
    const { contractAddress, tokenId } = fact;
    if (fact.standard === "ERC721") {
      plan.removals.push({ contractAddress, tokenId, owner: fact.owner ?? "", mode: fact.owner ? "others" : "all" });
      if (fact.owner) plan.amounts.push({ contractAddress, tokenId, owner: fact.owner, amount: "1" });
    } else if (fact.amount > 0n) {
      plan.amounts.push({ contractAddress, tokenId, owner: fact.owner, amount: fact.amount.toString() });
    } else {
      plan.removals.push({ contractAddress, tokenId, owner: fact.owner, mode: "owner" });
    }
  }
  return plan;
}

export async function writeOwnership(tx: Db, chain: Chain, facts: OwnershipFact[]): Promise<void> {
  const { removals, amounts } = planOwnership(facts);

  if (removals.length > 0) {
    await tx.$executeRaw`
      DELETE FROM "TokenBalance" b
      USING unnest(
        ${removals.map((r) => r.contractAddress)}::text[],
        ${removals.map((r) => r.tokenId)}::text[],
        ${removals.map((r) => r.owner)}::text[],
        ${removals.map((r) => r.mode)}::text[]
      ) AS f("contractAddress", "tokenId", "owner", "mode")
      WHERE b."chain" = ${chain}::"Chain"
        AND b."contractAddress" = f."contractAddress"
        AND b."tokenId" = f."tokenId"
        AND (
          f."mode" = 'all'
          OR (f."mode" = 'others' AND b."owner" <> f."owner")
          OR (f."mode" = 'owner' AND b."owner" = f."owner")
        )`;
  }

  if (amounts.length > 0) {
    await tx.$executeRaw`
      INSERT INTO "TokenBalance" ("id", "chain", "contractAddress", "tokenId", "owner", "amount", "updatedAt")
      SELECT gen_random_uuid()::text, ${chain}::"Chain", f."contractAddress", f."tokenId", f."owner", f."amount", now()
      FROM unnest(
        ${amounts.map((a) => a.contractAddress)}::text[],
        ${amounts.map((a) => a.tokenId)}::text[],
        ${amounts.map((a) => a.owner)}::text[],
        ${amounts.map((a) => a.amount)}::text[]
      ) AS f("contractAddress", "tokenId", "owner", "amount")
      ON CONFLICT ("chain", "contractAddress", "tokenId", "owner")
      DO UPDATE SET "amount" = EXCLUDED."amount", "updatedAt" = now()`;
  }
}
