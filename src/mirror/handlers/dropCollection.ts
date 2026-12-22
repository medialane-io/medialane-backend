import { Prisma } from "@prisma/client";
import { DropCollectionABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { callRpc, normalizeAddress } from "../../utils/starknet.js";
import { callResultParser, eventDecoder, field } from "../../utils/abi.js";
import { DROP_COLLECTION_SELECTORS } from "../../config/constants.js";
import { pollContractEvents } from "../poller.js";
import { getBlockTimestamp } from "../../utils/blockTimestamp.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const log = createLogger("mirror:dropCollection");

export type DropCollectionEvent =
  | { type: "mint"; kind: "CLAIM" | "ISSUE"; collectionAddress: string; wallet: string; quantity: string; firstTokenId: string; totalPaid: string }
  | { type: "root"; collectionAddress: string; root: string };

const hex = (v: string | bigint) => "0x" + BigInt(v).toString(16);
const decode = eventDecoder(DropCollectionABI);
const dropCall = callResultParser(DropCollectionABI);

export function parseDropCollectionEvent(event: RawStarknetEvent): DropCollectionEvent | null {
  const e = decode(event);
  const collectionAddress = normalizeAddress("STARKNET", event.from_address);
  if (e?.name === "Claimed" || e?.name === "Issued") {
    const claimed = e.name === "Claimed";
    return {
      type: "mint",
      kind: claimed ? "CLAIM" : "ISSUE",
      collectionAddress,
      wallet: field.address(claimed ? e.fields.claimer : e.fields.recipient),
      quantity: field.number(e.fields.quantity),
      firstTokenId: field.number(e.fields.first_token_id),
      totalPaid: claimed ? field.number(e.fields.total_paid) : "0",
    };
  }
  if (e?.name === "AllowlistRootSet") return { type: "root", collectionAddress, root: field.hex(e.fields.root) };
  return null;
}

export function dropEventLogIndexes(events: RawStarknetEvent[]): number[] {
  const counters = new Map<string, number>();
  return events.map((e) => {
    const key = `${e.transaction_hash}:${normalizeAddress("STARKNET", e.from_address)}`;
    const i = counters.get(key) ?? 0;
    counters.set(key, i + 1);
    return i;
  });
}

export async function withBlockTimes<T extends { blockNumber: bigint | number }>(
  rows: T[],
  blockTime: (block: number) => Promise<Date>,
): Promise<(T & { createdAt: Date })[]> {
  const times = new Map<bigint, Date>();
  for (const r of rows) {
    const block = BigInt(r.blockNumber);
    if (!times.has(block)) times.set(block, await blockTime(Number(block)));
  }
  return rows.map((r) => ({ ...r, createdAt: times.get(BigInt(r.blockNumber))! }));
}

export async function applyDropEvents(
  events: RawStarknetEvent[],
  blockTime: (block: number) => Promise<Date> = getBlockTimestamp,
): Promise<void> {
  const indexes = dropEventLogIndexes(events);
  const touched = new Set<string>();
  const mints: Prisma.DropMintCreateManyInput[] = [];
  for (const [i, event] of events.entries()) {
    const parsed = parseDropCollectionEvent(event);
    if (!parsed) continue;
    const blockNumber = BigInt(event.block_number ?? 0);
    if (parsed.type === "root") {
      await prisma.drop.updateMany({
        where: { chain: "STARKNET", collectionAddress: parsed.collectionAddress, allowlistRootBlock: { lte: blockNumber } },
        data: { allowlistRoot: parsed.root, allowlistRootBlock: blockNumber },
      });
      continue;
    }
    mints.push({
      chain: "STARKNET",
      collectionAddress: parsed.collectionAddress,
      kind: parsed.kind,
      wallet: parsed.wallet,
      quantity: parsed.quantity,
      firstTokenId: parsed.firstTokenId,
      totalPaid: parsed.totalPaid,
      blockNumber,
      txHash: event.transaction_hash ?? "",
      logIndex: indexes[i]!,
    });
    touched.add(parsed.collectionAddress);
  }
  if (mints.length) await prisma.dropMint.createMany({ data: await withBlockTimes(mints, blockTime), skipDuplicates: true });
  for (const collectionAddress of touched) await recountDrop(collectionAddress);
}

// The minted count is the contract's own; revenue and collectors are counted from the drop's mint events.
async function recountDrop(collectionAddress: string): Promise<void> {
  const where = { chain: "STARKNET" as const, collectionAddress };
  const [minted, claims, wallets] = await Promise.all([
    callRpc((p) => p.callContract({ contractAddress: collectionAddress, entrypoint: "total_minted", calldata: [] })),
    prisma.dropMint.aggregate({ where: { ...where, kind: "CLAIM" }, _sum: { totalPaid: true } }),
    prisma.$queryRaw<{ n: bigint }[]>`SELECT count(DISTINCT "wallet") AS n FROM "DropMint" WHERE "chain" = 'STARKNET' AND "collectionAddress" = ${collectionAddress}`,
  ]);
  await prisma.drop.updateMany({
    where,
    data: {
      minted: field.number(dropCall("total_minted", minted)),
      revenue: claims._sum.totalPaid ?? 0,
      collectors: Number(wallets[0]?.n ?? 0n),
    },
  });
}

export interface CatchUpDeps {
  latest(): Promise<number>;
  poll(p: { address: string; fromBlock: number; toBlock: number; keys: string[][] }): Promise<RawStarknetEvent[]>;
  apply(events: RawStarknetEvent[]): Promise<void>;
}

const chainCatchUp: CatchUpDeps = {
  latest: () => callRpc((p) => p.getBlockNumber()),
  poll: (p) => pollContractEvents(p),
  apply: applyDropEvents,
};

export async function catchUpDropEvents(collection: string, fromBlock: number, deps: CatchUpDeps = chainCatchUp): Promise<void> {
  const toBlock = await deps.latest();
  if (toBlock < fromBlock) return;
  const events = await deps.poll({ address: collection, fromBlock, toBlock, keys: [DROP_COLLECTION_SELECTORS.map(hex)] });
  await deps.apply(events);
  log.debug({ collection, fromBlock, toBlock, events: events.length }, "Drop events caught up");
}
