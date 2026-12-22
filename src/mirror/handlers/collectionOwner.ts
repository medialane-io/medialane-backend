import { num } from "starknet";
import { IPCollectionABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { OWNERSHIP_TRANSFERRED_SELECTOR } from "../../config/constants.js";
import { currentCollectionOwner } from "../../utils/collectionOwner.js";
import { serviceForFactory } from "../../utils/factoryService.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { eventDecoder, field } from "../../utils/abi.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const registry = eventDecoder(IPCollectionABI);
const SEL_OWNABLE = num.toHex(OWNERSHIP_TRANSFERRED_SELECTOR);

async function contractOf(event: RawStarknetEvent): Promise<string | null> {
  const selector = event.keys[0] ? num.toHex(event.keys[0]) : null;
  const emitter = normalizeAddress("STARKNET", event.from_address);
  if (selector === SEL_OWNABLE) return emitter;
  const e = registry(event);
  if (e?.name !== "CollectionOwnershipTransferred") return null;
  const row = await prisma.collection.findFirst({
    where: {
      chain: "STARKNET",
      service: serviceForFactory(emitter),
      collectionId: field.number(e.fields.collection_id),
    },
    select: { contractAddress: true },
  });
  return row?.contractAddress ?? null;
}

export async function applyOwnershipChanges(events: RawStarknetEvent[]): Promise<void> {
  const changed = new Set<string>();
  for (const event of events) {
    const contract = await contractOf(event);
    if (contract) changed.add(contract);
  }
  for (const contractAddress of changed) {
    const owner = await currentCollectionOwner("STARKNET", contractAddress);
    await prisma.collection.updateMany({ where: { chain: "STARKNET", contractAddress }, data: { owner } });
  }
}
