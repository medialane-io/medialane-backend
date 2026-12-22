import { num } from "starknet";
import { IPMarketplaceABI, Medialane1155ABI } from "@medialane/sdk/starknet";
import {
  ORDER_CREATED_SELECTOR,
  ORDER_FULFILLED_SELECTOR,
  ORDER_CANCELLED_SELECTOR,
  COUNTER_INCREMENTED_SELECTOR,
  TRANSFER_SELECTOR,
  TRANSFER_SINGLE_SELECTOR,
  TRANSFER_BATCH_SELECTOR,
  COLLECTION_CREATED_SELECTOR,
  STARKNET_COLLECTION_FACTORIES,
  STARKNET_MARKETPLACE_1155_CONTRACT,
} from "../config/constants.js";
import type {
  ParsedEvent,
  ParsedOrderCreated,
  ParsedOrderFulfilled,
  ParsedOrderCancelled,
  ParsedCounterIncremented,
  ParsedTransfer,
  ParsedTransferSingle,
  ParsedTransferBatch,
  ParsedCollectionCreated,
} from "../types/marketplace.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import { normalizeAddress, normalizeHash } from "../utils/starknet.js";
import { u256ToBigInt } from "../utils/bigint.js";
import { createLogger } from "../utils/logger.js";
import { eventDecoder, field } from "../utils/abi.js";
import { decodeCollectionCreatedEvent } from "./handlers/collectionCreated.js";

const log = createLogger("parser");

const SEL_ORDER_CREATED        = num.toHex(ORDER_CREATED_SELECTOR);
const SEL_ORDER_FULFILLED      = num.toHex(ORDER_FULFILLED_SELECTOR);
const SEL_ORDER_CANCELLED      = num.toHex(ORDER_CANCELLED_SELECTOR);
const SEL_TRANSFER             = num.toHex(TRANSFER_SELECTOR);
const SEL_TRANSFER_SINGLE      = num.toHex(TRANSFER_SINGLE_SELECTOR);
const SEL_TRANSFER_BATCH       = num.toHex(TRANSFER_BATCH_SELECTOR);
const SEL_COLLECTION_CREATED   = num.toHex(COLLECTION_CREATED_SELECTOR);
const SEL_COUNTER_INCREMENTED  = num.toHex(COUNTER_INCREMENTED_SELECTOR);

// Order events, decoded by the ABI of the marketplace that emitted them.
const marketplace721 = eventDecoder(IPMarketplaceABI);
const marketplace1155 = eventDecoder(Medialane1155ABI);
const MARKETPLACE_1155 = normalizeAddress("STARKNET", STARKNET_MARKETPLACE_1155_CONTRACT);
const MARKETPLACE_SELECTORS = new Set([SEL_ORDER_CREATED, SEL_ORDER_FULFILLED, SEL_ORDER_CANCELLED, SEL_COUNTER_INCREMENTED]);

const COLLECTION_FACTORIES = new Set(STARKNET_COLLECTION_FACTORIES.map((a) => normalizeAddress("STARKNET", a)));

export function parseEvent(
  event: RawStarknetEvent,
  logIndex: number
): ParsedEvent | null {
  const keys = event.keys.map((k) => num.toHex(k));
  const selector = keys[0];
  const blockNumber = BigInt(event.block_number);
  const { from_address } = event;
  const txHash = normalizeHash(event.transaction_hash);
  const contractAddress = normalizeAddress("STARKNET", from_address);

  try {
    const order = !MARKETPLACE_SELECTORS.has(selector) ? null : contractAddress === MARKETPLACE_1155 ? marketplace1155(event) : marketplace721(event);
    if (order?.name === "OrderCreated" || order?.name === "OrderCancelled") {
      return {
        type: order.name,
        orderHash: field.hex(order.fields.order_hash),
        offerer: field.address(order.fields.offerer),
        blockNumber,
        txHash,
        logIndex,
      } satisfies ParsedOrderCreated | ParsedOrderCancelled;
    }

    if (order?.name === "OrderFulfilled") {
      return {
        type: "OrderFulfilled",
        orderHash: field.hex(order.fields.order_hash),
        offerer: field.address(order.fields.offerer),
        fulfiller: field.address(order.fields.fulfiller),
        blockNumber,
        txHash,
        logIndex,
        ...(order.fields.quantity === undefined
          ? {}
          : { quantity: field.number(order.fields.quantity), remainingAmount: field.number(order.fields.remaining_amount) }),
      } satisfies ParsedOrderFulfilled;
    }

    if (order?.name === "CounterIncremented") {
      return {
        type: "CounterIncremented",
        offerer: field.address(order.fields.offerer),
        newCounter: field.number(order.fields.new_counter),
        blockNumber,
        txHash,
        logIndex,
      } satisfies ParsedCounterIncremented;
    }

    if (selector === SEL_TRANSFER) {

      if (keys.length >= 5) {
        return {
          type: "Transfer",
          contractAddress,
          from: normalizeAddress("STARKNET", keys[1]),
          to: normalizeAddress("STARKNET", keys[2]),
          tokenId: u256ToBigInt(keys[3], keys[4]).toString(),
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransfer;
      }

      if (keys.length === 4) {
        return {
          type: "Transfer",
          contractAddress,
          from: normalizeAddress("STARKNET", keys[1]),
          to: normalizeAddress("STARKNET", keys[2]),
          tokenId: BigInt(keys[3]).toString(),
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransfer;
      }

      if (keys.length === 3 && event.data.length >= 2) {
        return {
          type: "Transfer",
          contractAddress,
          from: normalizeAddress("STARKNET", keys[1]),
          to: normalizeAddress("STARKNET", keys[2]),
          tokenId: u256ToBigInt(event.data[0], event.data[1]).toString(),
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransfer;
      }

      if (keys.length === 1 && event.data.length >= 4) {
        return {
          type: "Transfer",
          contractAddress,
          from: normalizeAddress("STARKNET", event.data[0]),
          to: normalizeAddress("STARKNET", event.data[1]),
          tokenId: u256ToBigInt(event.data[2], event.data[3]).toString(),
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransfer;
      }
    }

    if (selector === SEL_TRANSFER_SINGLE) {

      if (keys.length >= 4 && event.data.length >= 4) {
        return {
          type: "TransferSingle",
          contractAddress,
          operator: normalizeAddress("STARKNET", keys[1]),
          from: normalizeAddress("STARKNET", keys[2]),
          to: normalizeAddress("STARKNET", keys[3]),
          tokenId: u256ToBigInt(event.data[0], event.data[1]).toString(),
          amount: u256ToBigInt(event.data[2], event.data[3]).toString(),
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransferSingle;
      }
    }

    if (selector === SEL_TRANSFER_BATCH) {

      if (keys.length >= 4 && event.data.length >= 1) {
        const data = event.data;
        const idsLen = Number(BigInt(data[0]));

        const idsEnd = 1 + idsLen * 2;
        if (data.length < idsEnd + 1) return null;
        const amountsLen = Number(BigInt(data[idsEnd]));
        if (idsLen !== amountsLen) {
          log.warn({ txHash, idsLen, amountsLen }, "TransferBatch ids/amounts length mismatch — skipping");
          return null;
        }
        const transfers: Array<{ tokenId: string; amount: string }> = [];
        for (let i = 0; i < idsLen; i++) {
          const idOffset = 1 + i * 2;
          const amtOffset = idsEnd + 1 + i * 2;
          if (amtOffset + 1 >= data.length) break;
          transfers.push({
            tokenId: u256ToBigInt(data[idOffset], data[idOffset + 1]).toString(),
            amount: u256ToBigInt(data[amtOffset], data[amtOffset + 1]).toString(),
          });
        }
        if (transfers.length === 0) return null;
        return {
          type: "TransferBatch",
          contractAddress,
          operator: normalizeAddress("STARKNET", keys[1]),
          from: normalizeAddress("STARKNET", keys[2]),
          to: normalizeAddress("STARKNET", keys[3]),
          transfers,
          blockNumber,
          txHash,
          logIndex,
        } satisfies ParsedTransferBatch;
      }
    }

    if (selector === SEL_COLLECTION_CREATED && COLLECTION_FACTORIES.has(contractAddress)) {
      const decoded = decodeCollectionCreatedEvent({ keys, data: event.data });
      if (!decoded) return null;
      return {
        type: "CollectionCreated",
        collectionId: decoded.collectionId,
        owner: decoded.owner,
        factoryAddress: contractAddress,
        blockNumber,
        txHash,
        logIndex,
      } satisfies ParsedCollectionCreated;
    }
  } catch (err) {
    log.warn({ err, selector, txHash }, "Failed to parse event");
  }

  return null;
}

export function parseEvents(events: RawStarknetEvent[]): ParsedEvent[] {

  const txCounters = new Map<string, number>();
  const results: ParsedEvent[] = [];
  for (const event of events) {
    const txHash = normalizeHash(event.transaction_hash);
    const n = txCounters.get(txHash) ?? 0;
    txCounters.set(txHash, n + 1);
    const parsed = parseEvent(event, n);
    if (parsed) results.push(parsed);
  }
  return results;
}

function normalizeTokenId(raw: string): string | null {
  try {
    return BigInt(raw).toString();
  } catch {
    return null;
  }
}

export function findTransferTo(
  rawEvents: RawStarknetEvent[],
  args: { contractAddress: string; tokenId: string; to: string }
): boolean {
  const normalizedTokenId = normalizeTokenId(args.tokenId);
  if (!normalizedTokenId) return false;
  const to = normalizeAddress("STARKNET", args.to);
  const contractAddress = normalizeAddress("STARKNET", args.contractAddress);

  for (const event of parseEvents(rawEvents)) {
    if (event.type !== "Transfer" && event.type !== "TransferSingle" && event.type !== "TransferBatch") continue;
    if (event.contractAddress !== contractAddress || event.to !== to) continue;
    if (event.type === "TransferBatch") {
      if (event.transfers.some((t) => t.tokenId === normalizedTokenId)) return true;
    } else if (event.tokenId === normalizedTokenId) {
      return true;
    }
  }
  return false;
}
