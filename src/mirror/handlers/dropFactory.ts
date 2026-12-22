import { DropFactoryABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { worker } from "../../orchestrator/worker.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:dropFactory");

const decode = eventDecoder(DropFactoryABI);

export interface DropCreated {
  dropId: string;
  organizer: string;
  collectionAddress: string;
  name: string;
  symbol: string;
  baseUri: string;
  maxSupply: string;
  startTime: string;
  endTime: string;
  price: string;
  paymentToken: string;
  maxPerWallet: string;
  allowlistRoot: string;
}

export function parseDropCreated(event: RawStarknetEvent): DropCreated | null {
  const e = decode(event);
  if (e?.name !== "DropCreated") return null;
  const d = e.fields;
  const terms = d.terms as Record<string, unknown>;
  return {
    dropId: field.number(d.drop_id),
    organizer: field.address(d.organizer),
    collectionAddress: field.address(d.collection_address),
    name: d.name as string,
    symbol: d.symbol as string,
    baseUri: d.base_uri as string,
    maxSupply: field.number(d.max_supply),
    startTime: field.number(terms.start_time),
    endTime: field.number(terms.end_time),
    price: field.number(terms.price),
    paymentToken: field.address(terms.payment_token),
    maxPerWallet: field.number(terms.max_per_wallet),
    allowlistRoot: field.hex(d.allowlist_root),
  };
}

export function dropRow(d: DropCreated, block: bigint) {
  return {
    chain: "STARKNET" as const,
    collectionAddress: d.collectionAddress,
    dropId: d.dropId,
    organizer: d.organizer,
    maxSupply: d.maxSupply,
    startTime: d.startTime,
    endTime: d.endTime,
    price: d.price,
    paymentToken: d.paymentToken,
    maxPerWallet: d.maxPerWallet,
    allowlistRoot: d.allowlistRoot,
    allowlistRootBlock: block,
    createdBlock: block,
  };
}

export async function handleDropCreated(event: RawStarknetEvent): Promise<string | null> {
  const txHash = event.transaction_hash ?? "";
  try {
    const created = parseDropCreated(event);
    if (!created) {
      log.warn({ txHash }, "DropCreated could not be decoded, skipping");
      return null;
    }
    if (created.collectionAddress === ZERO_ADDRESS) {
      log.warn({ txHash }, "DropCreated has zero collection_address, skipping");
      return null;
    }
    const block = BigInt(event.block_number ?? 0);
    await upsertCollectionFromFactory(prisma, {
      chain: "STARKNET",
      contractAddress: created.collectionAddress,
      service: "drop-collection",
      standard: "ERC721",
      collectionId: created.dropId,
      name: created.name,
      symbol: created.symbol,
      baseUri: created.baseUri,
      owner: created.organizer,
      startBlock: block,
    });
    await prisma.drop.upsert({
      where: { chain_collectionAddress: { chain: "STARKNET", collectionAddress: created.collectionAddress } },
      create: dropRow(created, block),
      update: {},
    });
    worker.enqueue({ type: "COLLECTION_METADATA_FETCH", chain: "STARKNET", contractAddress: created.collectionAddress });
    log.info({ dropId: created.dropId, collectionAddress: created.collectionAddress, organizer: created.organizer }, "Drop indexed");
    return created.collectionAddress;
  } catch (err) {
    log.error({ err, txHash }, "handleDropCreated failed");
    throw err;
  }
}
