import { POPFactoryABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { worker } from "../../orchestrator/worker.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:popFactory");

const decode = eventDecoder(POPFactoryABI);

export interface PopCollectionCreated {
  collectionId: string;
  organizer: string;
  collectionAddress: string;
  name: string;
  symbol: string;
  baseUri: string;
  claimEndTime: bigint;
}

export function parsePopCollectionCreated(event: RawStarknetEvent): PopCollectionCreated | null {
  const e = decode(event);
  if (e?.name !== "CollectionCreated") return null;
  const d = e.fields;
  return {
    collectionId: field.number(d.collection_id),
    organizer: field.address(d.organizer),
    collectionAddress: field.address(d.collection_address),
    name: d.name as string,
    symbol: d.symbol as string,
    baseUri: d.base_uri as string,
    claimEndTime: BigInt(d.claim_end_time as bigint),
  };
}

export async function handlePopCollectionCreated(event: RawStarknetEvent): Promise<string | null> {
  const txHash = event.transaction_hash ?? "";
  try {
    const created = parsePopCollectionCreated(event);
    if (!created) {
      log.warn({ txHash }, "POP CollectionCreated could not be decoded, skipping");
      return null;
    }
    if (created.collectionAddress === ZERO_ADDRESS) {
      log.warn({ txHash }, "POP CollectionCreated has zero collection_address, skipping");
      return null;
    }

    await upsertCollectionFromFactory(prisma, {
      chain: "STARKNET",
      contractAddress: created.collectionAddress,
      service: "pop-protocol",
      standard: "ERC721",
      collectionId: created.collectionId,
      name: created.name,
      symbol: created.symbol,
      baseUri: created.baseUri,
      owner: created.organizer,
      startBlock: BigInt(event.block_number ?? 0),
    });

    worker.enqueue({ type: "COLLECTION_METADATA_FETCH", chain: "STARKNET", contractAddress: created.collectionAddress });
    log.info(
      { collectionId: created.collectionId, collectionAddress: created.collectionAddress, organizer: created.organizer },
      "POP collection indexed",
    );
    return created.collectionAddress;
  } catch (err) {
    log.error({ err, txHash }, "handlePopCollectionCreated failed");
    throw err;
  }
}
