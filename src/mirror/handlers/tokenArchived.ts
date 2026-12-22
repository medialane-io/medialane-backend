import prisma from "../../db/client.js";
import { readArchived } from "../../chainRead/archived.js";
import { IPCollectionABI } from "@medialane/sdk/starknet";
import { serviceForFactory } from "../../utils/factoryService.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { eventDecoder, field } from "../../utils/abi.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

interface ArchivedPair {
  collectionId: string;
  tokenId: string;
}

const decode = eventDecoder(IPCollectionABI);

function pairsOf(event: RawStarknetEvent): ArchivedPair[] {
  const e = decode(event);
  if (e?.name === "TokenArchived") {
    return [{ collectionId: field.number(e.fields.collection_id), tokenId: field.number(e.fields.token_id) }];
  }
  if (e?.name === "TokenArchivedBatch") {
    const tokens = e.fields.token_ids as bigint[];
    return (e.fields.collection_ids as bigint[]).map((id, i) => ({ collectionId: field.number(id), tokenId: field.number(tokens[i]) }));
  }
  return [];
}

export async function applyTokensArchived(events: RawStarknetEvent[]): Promise<void> {
  for (const event of events) {
    const registry = normalizeAddress("STARKNET", event.from_address);
    for (const { collectionId, tokenId } of pairsOf(event)) {
      const collection = await prisma.collection.findFirst({
        where: { chain: "STARKNET", service: serviceForFactory(registry), collectionId },
        select: { contractAddress: true },
      });
      if (!collection) continue;
      const { contractAddress } = collection;
      if (!(await readArchived({ contractAddress, tokenId }))) continue;
      await prisma.$transaction([
        prisma.token.updateMany({ where: { chain: "STARKNET", contractAddress, tokenId }, data: { isArchived: true, isHidden: true } }),
        prisma.order.updateMany({
          where: { chain: "STARKNET", nftContract: contractAddress, nftTokenId: tokenId, status: "ACTIVE" },
          data: { status: "CANCELLED" },
        }),
      ]);
    }
  }
}
