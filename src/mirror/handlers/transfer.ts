import { type Chain, type Prisma, type TokenStandard } from "@prisma/client";
import type { ParsedTransfer, ParsedTransferSingle, ParsedTransferBatch } from "../../types/marketplace.js";
export type { ParsedTransfer, ParsedTransferSingle, ParsedTransferBatch };
import { ensureCollectionsFromActivity } from "../../utils/collection.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("handler:transfer");

export type TransferEvent = ParsedTransfer | ParsedTransferSingle | ParsedTransferBatch;

interface TransferRow {
  chain: Chain;
  contractAddress: string;
  tokenId: string;
  fromAddress: string;
  toAddress: string;
  amount: string;
  blockNumber: bigint;
  txHash: string;
  logIndex: number;
}

interface Movement {
  standard: TokenStandard;
  row: TransferRow;
}

function movementsOf(event: TransferEvent, chain: Chain): Movement[] {
  const { contractAddress, from, to, blockNumber, txHash, logIndex } = event;
  const base = { chain, contractAddress, fromAddress: from, toAddress: to, blockNumber, txHash };
  if (event.type === "Transfer") {
    return [{ standard: "ERC721", row: { ...base, tokenId: event.tokenId, amount: "1", logIndex } }];
  }
  if (event.type === "TransferSingle") {
    return [{ standard: "ERC1155", row: { ...base, tokenId: event.tokenId, amount: event.amount, logIndex } }];
  }
  return event.transfers.map(({ tokenId, amount }, i) => ({
    standard: "ERC1155" as const,
    row: { ...base, tokenId, amount, logIndex: logIndex * 10000 + i },
  }));
}

// A movement already stored under another log index is the same movement seen again.
const sameMovement = (r: Pick<TransferRow, "txHash" | "contractAddress" | "tokenId" | "fromAddress" | "toAddress" | "amount">) =>
  `${r.txHash}:${r.contractAddress}:${r.tokenId}:${r.fromAddress}:${r.toAddress}:${r.amount}`;

export async function writeTransfers(
  tx: Prisma.TransactionClient,
  chain: Chain,
  events: TransferEvent[],
): Promise<void> {
  const movements = events.flatMap((event) => movementsOf(event, chain));
  if (movements.length === 0) return;

  await ensureCollectionsFromActivity(
    tx,
    movements.map(({ standard, row }) => ({ chain, contractAddress: row.contractAddress, standard, blockNumber: row.blockNumber })),
  );

  const tokens = new Map<string, { chain: Chain; contractAddress: string; tokenId: string; metadataStatus: "PENDING" }>();
  for (const { row } of movements) {
    const key = `${row.contractAddress}:${row.tokenId}`;
    if (!tokens.has(key)) tokens.set(key, { chain, contractAddress: row.contractAddress, tokenId: row.tokenId, metadataStatus: "PENDING" });
  }
  await tx.token.createMany({ data: [...tokens.values()], skipDuplicates: true });

  const stored = await tx.transfer.findMany({
    where: { chain, txHash: { in: [...new Set(movements.map(({ row }) => row.txHash))] } },
    select: { txHash: true, contractAddress: true, tokenId: true, fromAddress: true, toAddress: true, amount: true },
  });
  const seen = new Set(stored.map(sameMovement));
  const fresh: TransferRow[] = [];
  for (const { row } of movements) {
    const key = sameMovement(row);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(row);
  }
  if (fresh.length > 0) await tx.transfer.createMany({ data: fresh, skipDuplicates: true });

  log.debug({ chain, events: events.length, movements: movements.length, recorded: fresh.length }, "Transfers processed");
}
