import type { BlockIdentifier } from "starknet";
import type { Prisma } from "@prisma/client";
import { parseEvent, parseEvents } from "./parser.js";
import { handleOrderCreated, handleOrderCreated1155 } from "./handlers/orderCreated.js";
import { handleOrderFulfilled } from "./handlers/orderFulfilled.js";
import { handleOrderCancelled } from "./handlers/orderCancelled.js";
import { handleCounterIncremented } from "./handlers/counterIncremented.js";
import { cleanupGhostListings } from "./handlers/ghostListingCleanup.js";
import { writeTransfers, type TransferEvent } from "./handlers/transfer.js";
import { writeOwnership } from "./handlers/ownership.js";
import { ownershipKeys, readOwnership, type OwnershipFact } from "../chainRead/ownership.js";
import { resolveCollectionCreated } from "./handlers/collectionCreated.js";
import { upsertCollectionFromFactory } from "../utils/collection.js";
import { serviceForFactory } from "../utils/factoryService.js";
import { worker } from "../orchestrator/worker.js";
import prisma from "../db/client.js";
import { createLogger } from "../utils/logger.js";
import { normalizeAddress } from "../utils/starknet.js";
import { STARKNET_MARKETPLACE_1155_CONTRACT } from "../config/constants.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import type { ParsedTransfer, ParsedTransferSingle } from "../types/marketplace.js";

const log = createLogger("mirror:apply");

export type Chain = "STARKNET";

export interface ApplyOutcome {
  parsed: ReturnType<typeof parseEvents>;
  affectedContracts: Set<string>;
  orderNftContracts: Set<string>;
  fulfilledOrCancelledHashes: string[];
}

export function isMarketplace1155Event(event: RawStarknetEvent): boolean {
  if (!STARKNET_MARKETPLACE_1155_CONTRACT || !event.from_address) return false;
  return (
    normalizeAddress("STARKNET", event.from_address) ===
    normalizeAddress("STARKNET", STARKNET_MARKETPLACE_1155_CONTRACT)
  );
}

export function deduplicateTransfers(
  parsed: ReturnType<typeof parseEvents>,
): ReturnType<typeof parseEvents> {
  const fingerprint = (e: ParsedTransfer | ParsedTransferSingle) =>
    `${e.txHash}:${e.contractAddress}:${e.tokenId}:${e.from}:${e.to}`;

  const singles = new Set(
    parsed
      .filter((e): e is ParsedTransferSingle => e.type === "TransferSingle")
      .map(fingerprint),
  );

  return parsed.filter((e) => {
    if (e.type !== "Transfer") return true;
    return !singles.has(fingerprint(e as ParsedTransfer));
  });
}

export async function prepareOwnership(
  raw: RawStarknetEvent[],
  read: typeof readOwnership = readOwnership,
): Promise<OwnershipFact[]> {
  const parsed = deduplicateTransfers(parseEvents(raw.filter((e) => !isMarketplace1155Event(e))));
  return read(ownershipKeys(parsed));
}

export async function applyEvents(
  raw: RawStarknetEvent[],
  tx: Prisma.TransactionClient,
  chain: Chain,
  ownership: OwnershipFact[],
): Promise<ApplyOutcome> {
  const marketplace1155 = raw.filter(isMarketplace1155Event);
  const rest = raw.filter((e) => !isMarketplace1155Event(e));

  const parsed = deduplicateTransfers(parseEvents(rest));

  const affectedContracts = new Set<string>();
  const orderNftContracts = new Set<string>();
  const fulfilledOrCancelledHashes: string[] = [];
  const transfers: TransferEvent[] = [];

  for (const event of parsed) {
    switch (event.type) {
      case "OrderCreated": {
        const nftContract = await handleOrderCreated(event, tx, chain);
        if (nftContract) orderNftContracts.add(nftContract);
        break;
      }
      case "OrderFulfilled":
        await handleOrderFulfilled(event, tx, chain);
        await cleanupGhostListings(event.orderHash, tx, chain);
        fulfilledOrCancelledHashes.push(event.orderHash);
        break;
      case "OrderCancelled":
        await handleOrderCancelled(event, tx, chain);
        fulfilledOrCancelledHashes.push(event.orderHash);
        break;
      case "CounterIncremented":
        await handleCounterIncremented(event, tx, chain);
        break;
      case "Transfer":
      case "TransferSingle":
      case "TransferBatch":
        transfers.push(event);
        affectedContracts.add(event.contractAddress);
        break;
    }
  }

  await writeTransfers(tx, chain, transfers);

  await applyMarketplace1155(marketplace1155, tx, chain, {
    orderNftContracts,
    fulfilledOrCancelledHashes,
  });

  await writeOwnership(tx, chain, ownership);

  return { parsed, affectedContracts, orderNftContracts, fulfilledOrCancelledHashes };
}

async function applyMarketplace1155(
  events: RawStarknetEvent[],
  tx: Prisma.TransactionClient,
  chain: Chain,
  out: { orderNftContracts: Set<string>; fulfilledOrCancelledHashes: string[] },
): Promise<void> {
  const txCounters = new Map<string, number>();
  for (const rawEvent of events) {
    const evTxHash = rawEvent.transaction_hash ?? "";
    const logIndex = txCounters.get(evTxHash) ?? 0;
    txCounters.set(evTxHash, logIndex + 1);

    const event = parseEvent(rawEvent, logIndex);
    if (event?.type === "OrderCreated") {
      const nftContract = await handleOrderCreated1155(event, tx, chain);
      if (nftContract) out.orderNftContracts.add(nftContract);
    } else if (event?.type === "OrderFulfilled") {
      const { isFinalFill } = await handleOrderFulfilled(event, tx, chain);
      if (isFinalFill) await cleanupGhostListings(event.orderHash, tx, chain);
      out.fulfilledOrCancelledHashes.push(event.orderHash);
    } else if (event?.type === "OrderCancelled") {
      await handleOrderCancelled(event, tx, chain);
      out.fulfilledOrCancelledHashes.push(event.orderHash);
    } else if (event?.type === "CounterIncremented") {
      await handleCounterIncremented(event, tx, chain);
    }
  }
}

export async function applyCollectionsCreated(
  parsed: ReturnType<typeof parseEvents>,
  chain: Chain,
  blockIdentifier: BlockIdentifier = "latest",
): Promise<Set<string>> {
  const created = new Set<string>();

  for (const event of parsed) {
    if (event.type !== "CollectionCreated") continue;

    const resolved = await resolveCollectionCreated(event, blockIdentifier);
    if (!resolved) continue;

    await upsertCollectionFromFactory(prisma, {
      chain,
      contractAddress: resolved.contractAddress,
      service: serviceForFactory(event.factoryAddress),
      standard: "ERC721",
      collectionId: event.collectionId,
      name: resolved.name,
      symbol: resolved.symbol,
      baseUri: resolved.baseUri,
      owner: resolved.owner,
      startBlock: resolved.startBlock,
    });

    worker.enqueue({
      type: "COLLECTION_METADATA_FETCH",
      chain,
      contractAddress: resolved.contractAddress,
    });

    created.add(resolved.contractAddress);
    log.info(
      { collectionId: event.collectionId, contractAddress: resolved.contractAddress },
      "New collection indexed",
    );
  }

  return created;
}
