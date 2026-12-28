import { num } from "starknet";
import prisma from "../../db/client.js";
import { normalizeHash } from "../../utils/starknet.js";
import {
  verifyMarketplaceTx,
  fetchTransactionOwnership,
  settledByAnotherWallet,
  verifyTransactionSucceeded,
  checkOnChainOrderCancelled,
  fetchMarketplaceReceiptEvents,
  fetchReceiptEvents,
  isMarketplaceContract,
} from "../../utils/txVerifier.js";
import { getServiceByMarketplaceAddress } from "../../utils/collection.js";
import { handleOrderCreated, handleOrderCreated1155 } from "../../mirror/handlers/orderCreated.js";
import { handleOrderFulfilled } from "../../mirror/handlers/orderFulfilled.js";
import { handleOrderCancelled } from "../../mirror/handlers/orderCancelled.js";
import { writeTransfers } from "../../mirror/handlers/transfer.js";
import { writeOwnership } from "../../mirror/handlers/ownership.js";
import { chainCallAt } from "../../chainRead/call.js";
import { ownershipKeys, readOwnership } from "../../chainRead/ownership.js";
import { parseEvent, parseEvents } from "../../mirror/parser.js";
import type { RawStarknetEvent } from "../../types/starknet.js";
import { runTransferFollowups } from "../transferFollowup.js";
import type { ParsedTransfer, ParsedTransferBatch, ParsedTransferSingle } from "../../types/marketplace.js";
import { getTokenByAddress, ORDER_CANCELLED_SELECTOR, ORDER_CREATED_SELECTOR, ORDER_FULFILLED_SELECTOR } from "../../config/constants.js";
import { createLogger } from "../../utils/logger.js";

const log = createLogger("intent:settle");

export const MARKETPLACE_INTENT_TYPES = new Set(["CREATE_LISTING", "MAKE_OFFER", "FULFILL_ORDER", "CANCEL_ORDER", "COUNTER_OFFER"]);

export const RECEIPT_HYDRATED_INTENT_TYPES = new Set(["MINT"]);

const ORDER_CREATING_INTENT_TYPES = new Set(["CREATE_LISTING", "MAKE_OFFER", "COUNTER_OFFER"]);

const ORDER_CREATED_SELECTOR_HEX = num.toHex(ORDER_CREATED_SELECTOR);
export const ORDER_FULFILLED_SELECTOR_HEX = num.toHex(ORDER_FULFILLED_SELECTOR);
export const ORDER_CANCELLED_SELECTOR_HEX = num.toHex(ORDER_CANCELLED_SELECTOR);

function isNftTransferEvent(
  event: ReturnType<typeof parseEvents>[number]
): event is ParsedTransfer | ParsedTransferSingle | ParsedTransferBatch {
  return (
    (event.type === "Transfer" || event.type === "TransferSingle" || event.type === "TransferBatch") &&
    !getTokenByAddress(event.contractAddress)
  );
}

export async function verifyAndSettle(intentId: string, txHash: string): Promise<void> {
  const intent = await prisma.transactionIntent.findUnique({
    where: { id: intentId },
    select: { type: true, orderHash: true, requester: true },
  });
  const verifyResult = intent?.type && MARKETPLACE_INTENT_TYPES.has(intent.type)
    ? await verifyMarketplaceTx(txHash)
    : await verifyTransactionSucceeded(txHash);

  if (verifyResult.status === "CONFIRMED" && intent?.requester) {
    const ownership = await fetchTransactionOwnership(txHash);
    if (settledByAnotherWallet(ownership, intent.requester)) {
      log.warn(
        { intentId, txHash, sender: ownership.sender, requester: intent.requester },
        "Intent refused: the transaction does not belong to the wallet it was built for",
      );
      await prisma.transactionIntent.update({
        where: { id: intentId },
        data: { status: "FAILED" },
      });
      return;
    }
  }

  if (verifyResult.status === "CONFIRMED") {
    let hydratedOrderHash: string | undefined;
    if (intent?.type && ORDER_CREATING_INTENT_TYPES.has(intent.type)) {
      try {
        const orderHashes = await hydrateCreatedOrdersFromTx(txHash);
        hydratedOrderHash = orderHashes[0];
      } catch (err) {
        log.error({ err, intentId, txHash, type: intent.type }, "Failed to hydrate created order from confirmed tx");
      }
    }
    if (intent?.type === "FULFILL_ORDER") {
      try {
        await hydrateFulfillmentFromTx(txHash);
      } catch (err) {
        log.error({ err, intentId, txHash, orderHash: intent.orderHash }, "Failed to hydrate fulfillment from confirmed tx");
      }
    }
    if (intent?.type === "MINT") {
      try {
        await hydrateTransfersFromTx(txHash);
      } catch (err) {
        log.error({ err, intentId, txHash }, "Failed to hydrate mint transfers from confirmed tx");
      }
    }

    if (intent?.type === "CANCEL_ORDER" && intent.orderHash) {

      let cancelled = false;
      try {
        cancelled = await hydrateCancellationFromTx(txHash, intent.orderHash);
      } catch (err) {
        log.error({ err, intentId, txHash, orderHash: intent.orderHash }, "Failed to hydrate cancellation from confirmed tx");
      }

      await prisma.transactionIntent.update({
        where: { id: intentId },
        data: { status: cancelled ? "CONFIRMED" : "FAILED" },
      });

      if (cancelled) {
        log.info({ intentId, txHash, orderHash: intent.orderHash }, "Intent CONFIRMED");
      } else {
        log.warn({ intentId, txHash, orderHash: intent.orderHash }, "Tx succeeded but had no OrderCancelled event for this order — intent FAILED");
      }
      return;
    }

    await prisma.transactionIntent.update({
      where: { id: intentId },
      data: { status: "CONFIRMED", ...(hydratedOrderHash ? { orderHash: hydratedOrderHash } : {}) },
    });
    log.info({ intentId, txHash, type: intent?.type }, "Intent CONFIRMED");
  } else {
    await prisma.transactionIntent.update({
      where: { id: intentId },
      data: { status: "FAILED" },
    });
    log.warn({ intentId, txHash, reason: verifyResult.failReason }, "Intent FAILED");

    if (intent?.type === "CANCEL_ORDER" && intent.orderHash) {
      const order = await prisma.order.findUnique({
        where: { chain_orderHash: { chain: "STARKNET", orderHash: intent.orderHash } },
        select: { offerItemType: true },
      });
      const is1155 = order?.offerItemType === "ERC1155";
      const alreadyCancelled = await checkOnChainOrderCancelled(intent.orderHash, is1155);
      if (alreadyCancelled) {
        await prisma.order.updateMany({
          where: {
            chain: "STARKNET",
            orderHash: intent.orderHash,
            status: "ACTIVE",
          },
          data: { status: "CANCELLED" },
        });
        log.info({ intentId, orderHash: intent.orderHash }, "Stale order synced to CANCELLED after failed cancel tx");
      }
    }
  }
}

export async function hydrateCreatedOrdersFromTx(txHash: string): Promise<string[]> {
  const events = await fetchMarketplaceReceiptEvents(txHash);
  const createdEvents = events.filter((event) => num.toHex(event.keys[0] ?? "0x0") === ORDER_CREATED_SELECTOR_HEX);

  if (!createdEvents.length) {
    log.warn({ txHash }, "Confirmed marketplace tx had no OrderCreated events to hydrate");
    return [];
  }

  const hydratedOrderHashes: string[] = [];
  await prisma.$transaction(async (tx) => {
    for (const event of createdEvents) {
      const parsed = parseEvent(event as RawStarknetEvent, 0);
      if (parsed?.type !== "OrderCreated") continue;
      if (getServiceByMarketplaceAddress(event.from_address)?.standard === "ERC1155") {
        await handleOrderCreated1155(parsed, tx, "STARKNET");
      } else {
        await handleOrderCreated(parsed, tx, "STARKNET");
      }
      hydratedOrderHashes.push(parsed.orderHash);
    }
  }, { timeout: 60000 });

  log.info({ txHash, orderHashes: hydratedOrderHashes }, "Hydrated marketplace orders from confirmed tx");
  return hydratedOrderHashes;
}

export async function hydrateFulfillmentFromTx(txHash: string): Promise<void> {
  const rawEvents = (await fetchReceiptEvents(txHash)).filter(
    (event) =>
      num.toHex(event.keys[0] ?? "0x0") !== ORDER_FULFILLED_SELECTOR_HEX || isMarketplaceContract(event.from_address),
  );
  const parsedEvents = parseEvents(rawEvents);
  const transferEvents = parsedEvents.filter(isNftTransferEvent);
  const ownership = await readOwnership(ownershipKeys(transferEvents), chainCallAt("pre_confirmed"));

  await prisma.$transaction(async (tx) => {
    for (const event of parsedEvents) {
      if (event.type === "OrderFulfilled") await handleOrderFulfilled(event, tx, "STARKNET");
    }
    await writeTransfers(tx, "STARKNET", transferEvents);
    await writeOwnership(tx, "STARKNET", ownership);
  }, { timeout: 60000 });

  const followup = await runTransferFollowups(transferEvents, "STARKNET");

  log.info({ txHash, followup }, "Hydrated fulfillment and transfer balances from confirmed tx");
}

export async function hydrateCancellationFromTx(txHash: string, expectedOrderHash: string): Promise<boolean> {
  const events = await fetchMarketplaceReceiptEvents(txHash);
  const normalizedExpected = normalizeHash(expectedOrderHash);
  const matched = events
    .map((event) => parseEvent(event as RawStarknetEvent, 0))
    .find((parsed) => parsed?.type === "OrderCancelled" && normalizeHash(parsed.orderHash) === normalizedExpected);
  if (matched?.type !== "OrderCancelled") return false;

  await prisma.$transaction(async (tx) => {
    await handleOrderCancelled(matched, tx, "STARKNET");
  });

  log.info({ txHash, orderHash: expectedOrderHash }, "Hydrated order cancellation from confirmed tx");
  return true;
}

export async function hydrateTransfersFromTx(txHash: string): Promise<void> {
  const rawEvents = await fetchReceiptEvents(txHash);
  const parsedEvents = parseEvents(rawEvents);
  const transferEvents = parsedEvents.filter(isNftTransferEvent);
  const ownership = await readOwnership(ownershipKeys(transferEvents), chainCallAt("pre_confirmed"));

  await prisma.$transaction(async (tx) => {
    await writeTransfers(tx, "STARKNET", transferEvents);
    await writeOwnership(tx, "STARKNET", ownership);
  }, { timeout: 60000 });

  const followup = await runTransferFollowups(transferEvents, "STARKNET");

  log.info({ txHash, followup }, "Hydrated NFT transfers from confirmed tx");
}
