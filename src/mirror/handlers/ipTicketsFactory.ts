import { IPTicketCollectionFactoryABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { worker } from "../../orchestrator/worker.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:ipTicketsFactory");

const decode = eventDecoder(IPTicketCollectionFactoryABI);

export async function handleIPTicketsCollectionDeployed(event: RawStarknetEvent): Promise<string | null> {
  const txHash = event.transaction_hash ?? "";
  try {
    const e = decode(event);
    if (e?.name !== "CollectionDeployed") {
      log.warn({ txHash }, "CollectionDeployed: event could not be decoded, skipping");
      return null;
    }

    const collectionAddress = field.address(e.fields.collection_address);
    const owner = field.address(e.fields.owner);

    if (collectionAddress === ZERO_ADDRESS) {
      log.warn({ txHash }, "CollectionDeployed has zero collection_address, skipping");
      return null;
    }

    const startBlock = BigInt(event.block_number ?? 0);

    const name = e.fields.name as string;
    const symbol = e.fields.symbol as string;

    await upsertCollectionFromFactory(prisma, {
      chain: "STARKNET",
      contractAddress: collectionAddress,
      service: "ip-tickets",
      standard: "ERC1155",
      name: name || null,
      symbol: symbol || null,
      baseUri: null,
      owner,
      startBlock,
    });

    worker.enqueue({
      type: "COLLECTION_METADATA_FETCH",
      chain: "STARKNET",
      contractAddress: collectionAddress,
    });

    log.info({ collectionAddress, owner, name, symbol, txHash }, "IP Tickets collection deployed and indexed");
    return collectionAddress;
  } catch (err) {
    log.error({ err, txHash }, "handleIPTicketsCollectionDeployed failed");
    throw err;
  }
}
