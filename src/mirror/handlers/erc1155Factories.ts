import { IPClubFactoryABI, IPCollection1155FactoryABI, IPTicketCollectionFactoryABI } from "@medialane/sdk/starknet";
import type { ServiceId } from "@medialane/sdk";
import prisma from "../../db/client.js";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { worker } from "../../orchestrator/worker.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:erc1155Factories");

interface Erc1155Factory {
  abi: unknown;
  event: string;
  service: ServiceId;
  storesBaseUri: boolean;
}

function deployedHandler({ abi, event: eventName, service, storesBaseUri }: Erc1155Factory) {
  const decode = eventDecoder(abi);

  return async (event: RawStarknetEvent): Promise<string | null> => {
    const txHash = event.transaction_hash ?? "";
    try {
      const e = decode(event);
      if (e?.name !== eventName) {
        log.warn({ txHash, service }, `${eventName}: event could not be decoded, skipping`);
        return null;
      }

      const collectionAddress = field.address(e.fields.collection_address);
      if (collectionAddress === ZERO_ADDRESS) {
        log.warn({ txHash, service }, `${eventName} has zero collection_address, skipping`);
        return null;
      }

      const owner = field.address(e.fields.owner);
      const name = e.fields.name as string;
      const symbol = e.fields.symbol as string;
      const baseUri = storesBaseUri ? (e.fields.base_uri as string) || null : null;

      await upsertCollectionFromFactory(prisma, {
        chain: "STARKNET",
        contractAddress: collectionAddress,
        service,
        standard: "ERC1155",
        name: name || null,
        symbol: symbol || null,
        baseUri,
        owner,
        startBlock: BigInt(event.block_number ?? 0),
      });

      worker.enqueue({ type: "COLLECTION_METADATA_FETCH", chain: "STARKNET", contractAddress: collectionAddress });

      log.info({ collectionAddress, owner, name, symbol, service, txHash }, "Collection deployed and indexed");
      return collectionAddress;
    } catch (err) {
      log.error({ err, txHash, service }, `${eventName} failed`);
      throw err;
    }
  };
}

export const handleIP1155CollectionDeployed = deployedHandler({
  abi: IPCollection1155FactoryABI,
  event: "CollectionDeployed",
  service: "mip-erc1155",
  storesBaseUri: true,
});

export const handleIPTicketsCollectionDeployed = deployedHandler({
  abi: IPTicketCollectionFactoryABI,
  event: "CollectionDeployed",
  service: "ip-tickets",
  storesBaseUri: false,
});

export const handleIPClubDeployed = deployedHandler({
  abi: IPClubFactoryABI,
  event: "ClubDeployed",
  service: "ip-club",
  storesBaseUri: false,
});
