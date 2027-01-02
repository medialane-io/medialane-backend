import { PassportABI, PassportFactoryABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { PASSPORT_STAMP_ADDED_SELECTOR, ZERO_ADDRESS } from "../../config/constants.js";
import { worker } from "../../orchestrator/worker.js";
import { eventDecoder, field } from "../../utils/abi.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { createLogger } from "../../utils/logger.js";
import { callRpc, normalizeAddress } from "../../utils/starknet.js";
import { pollContractEvents } from "../poller.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:passport");

const decodeFactory = eventDecoder(PassportFactoryABI);
const decodePassport = eventDecoder(PassportABI);

export interface PassportCreated {
  passportId: string;
  organizer: string;
  passportAddress: string;
  name: string;
  symbol: string;
  baseUri: string;
  stamps: string[];
  required: number;
}

export function parsePassportCreated(event: RawStarknetEvent): PassportCreated | null {
  const e = decodeFactory(event);
  if (e?.name !== "PassportCreated") return null;
  const d = e.fields;
  return {
    passportId: field.number(d.passport_id),
    organizer: field.address(d.organizer),
    passportAddress: field.address(d.passport_address),
    name: d.name as string,
    symbol: d.symbol as string,
    baseUri: d.base_uri as string,
    stamps: (d.stamps as unknown[]).map(field.address),
    required: Number(field.number(d.required)),
  };
}

export function parseStampAdded(event: RawStarknetEvent): { passportAddress: string; stamp: string } | null {
  const e = decodePassport(event);
  if (e?.name !== "StampAdded") return null;
  return { passportAddress: normalizeAddress("STARKNET", event.from_address), stamp: field.address(e.fields.collection) };
}

export async function handlePassportCreated(event: RawStarknetEvent): Promise<string | null> {
  const txHash = event.transaction_hash ?? "";
  try {
    const created = parsePassportCreated(event);
    if (!created || created.passportAddress === ZERO_ADDRESS) {
      log.warn({ txHash }, "PassportCreated could not be read, skipping");
      return null;
    }
    const block = BigInt(event.block_number ?? 0);
    const collectionAddress = created.passportAddress;
    await upsertCollectionFromFactory(prisma, {
      chain: "STARKNET",
      contractAddress: collectionAddress,
      service: "nft-passport",
      standard: "ERC721",
      collectionId: created.passportId,
      name: created.name,
      symbol: created.symbol,
      baseUri: created.baseUri,
      owner: created.organizer,
      startBlock: block,
    });
    await prisma.passport.upsert({
      where: { chain_collectionAddress: { chain: "STARKNET", collectionAddress } },
      create: {
        chain: "STARKNET",
        collectionAddress,
        passportId: created.passportId,
        organizer: created.organizer,
        required: created.required,
        stamps: created.stamps,
        createdBlock: block,
      },
      update: {},
    });
    worker.enqueue({ type: "COLLECTION_METADATA_FETCH", chain: "STARKNET", contractAddress: collectionAddress });
    log.info({ passportId: created.passportId, collectionAddress, organizer: created.organizer }, "Passport indexed");
    return collectionAddress;
  } catch (err) {
    log.error({ err, txHash }, "handlePassportCreated failed");
    throw err;
  }
}

/** Appends each stamp once, so reading the same events again changes nothing. */
export async function applyStampsAdded(events: RawStarknetEvent[]): Promise<void> {
  for (const event of events) {
    const added = parseStampAdded(event);
    if (!added) continue;
    await prisma.passport.updateMany({
      where: { chain: "STARKNET", collectionAddress: added.passportAddress, NOT: { stamps: { has: added.stamp } } },
      data: { stamps: { push: added.stamp } },
    });
  }
}

/** Reads the stamps a passport gained before it was indexed. */
export async function catchUpStamps(passport: string, fromBlock: number): Promise<void> {
  const toBlock = await callRpc((p) => p.getBlockNumber());
  if (toBlock < fromBlock) return;
  await applyStampsAdded(await pollContractEvents({ address: passport, fromBlock, toBlock, keys: [[PASSPORT_STAMP_ADDED_SELECTOR]] }));
}
