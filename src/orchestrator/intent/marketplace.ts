import {
  buildIntent,
  resolveIntentInputs,
  ORDER_START_DELAY_SECONDS,
  ORDER_START_WINDOW_SECONDS,
  type CancelIntentParams,
  type CounterOfferIntentParams,
  type FulfillInputs,
  type IntentOrder,
  type IntentReaders,
  type ListingIntentParams,
  type OfferIntentParams,
} from "@medialane/sdk/starknet";
import { appFeeConfig, type IntentBuildContext } from "./fee.js";
import { mintReaders } from "./collection.js";
import { sdkConfig } from "./sdkConfig.js";
import { sponsorshipReaders } from "./sponsorship.js";
import type { FulfillOrderIntentBody } from "../../types/intents.js";
import prisma from "../../db/client.js";
import { readOwnership } from "../../chainRead/ownership.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { IntentRefusal } from "./refusal.js";
import { fetchOrderDetails721, fetchOrderDetails1155 } from "../../mirror/handlers/orderCreated.js";
import type { OnChainOrderDetails } from "../../types/marketplace.js";
import { fetchCounter, fetchCounter1155, fetchRoyaltyMaxBps, generateSalt } from "./shared.js";


type OrderTimingRequest = { salt?: string; startTime?: number };
type ListingIntentRequest = Omit<ListingIntentParams, "salt" | "startTime"> & OrderTimingRequest;
type OfferIntentRequest = Omit<OfferIntentParams, "salt" | "startTime"> & OrderTimingRequest;
type CounterOfferIntentRequest = Omit<CounterOfferIntentParams, "salt" | "startTime"> & OrderTimingRequest;

const ORDER_UNAVAILABLE = "This order is no longer available.";
const ORDER_LACKS_QUANTITY = "This order has fewer items left than requested.";

async function chainOrder(orderHash: string): Promise<OnChainOrderDetails | null> {
  const row = await prisma.order.findUnique({
    where: { chain_orderHash: { chain: "STARKNET", orderHash } },
    select: { offerItemType: true, considerationItemType: true },
  });
  if (!row) return null;
  const is1155 = row.offerItemType === "ERC1155" || row.considerationItemType === "ERC1155";
  return is1155 ? fetchOrderDetails1155(orderHash) : fetchOrderDetails721(orderHash);
}

async function openOrder(orderHash: string): Promise<OnChainOrderDetails | null> {
  const order = await chainOrder(orderHash);
  if (order && order.status !== "active") throw new IntentRefusal(ORDER_UNAVAILABLE);
  return order;
}

function toIntentOrder(order: OnChainOrderDetails): IntentOrder {
  return {
    offer: {
      itemType: order.offerItemType,
      token: order.offerToken,
      identifier: order.offerIdentifier,
      startAmount: order.offerAmount,
      endAmount: order.offerAmount,
    },
    consideration: {
      itemType: order.considerationItemType,
      token: order.considerationToken,
      identifier: order.considerationIdentifier,
      startAmount: order.considerationAmount,
      endAmount: order.considerationAmount,
      recipient: order.considerationRecipient,
    },
  };
}

export const orderReaders: IntentReaders = {
  ...mintReaders,
  ...sponsorshipReaders,
  counterOf: (offerer, standard) => (standard === "ERC1155" ? fetchCounter1155(offerer) : fetchCounter(offerer)),
  royaltyCapOf: fetchRoyaltyMaxBps,
  async orderOf(orderHash) {
    const order = await openOrder(orderHash);
    return order && toIntentOrder(order);
  },
};

export function withOrderTiming<P extends OrderTimingRequest>(request: P): P & { salt: string; startTime: number } {
  const now = Math.floor(Date.now() / 1000);
  if (request.startTime !== undefined && Math.abs(request.startTime - now) > ORDER_START_WINDOW_SECONDS) {
    throw new IntentRefusal("The order's start time is out of range");
  }
  return { ...request, salt: request.salt ?? generateSalt(), startTime: request.startTime ?? now + ORDER_START_DELAY_SECONDS };
}

const SELLER_NO_LONGER_OWNS = "This listing is no longer available because the seller no longer owns this item.";
const SELLER_LACKS_QUANTITY = "The seller no longer has enough of this item to complete this purchase.";

export async function buildCreateListingIntent(body: ListingIntentRequest) {
  const params = withOrderTiming(body);
  return buildIntent("listing", params, await resolveIntentInputs("listing", params, orderReaders), sdkConfig);
}

export async function buildMakeOfferIntent(body: OfferIntentRequest) {
  const params = withOrderTiming(body);
  return buildIntent("offer", params, await resolveIntentInputs("offer", params, orderReaders), sdkConfig);
}

const isNft = (itemType: string) => itemType === "ERC721" || itemType === "ERC1155";

export async function buildFulfillOrderIntent(body: FulfillOrderIntentBody, ctx: IntentBuildContext = { appId: "" }) {
  const order = await openOrder(body.orderHash);
  if (!order) throw new IntentRefusal(ORDER_UNAVAILABLE);
  const readers = { ...orderReaders, orderOf: async () => toIntentOrder(order) };
  const inputs = (await resolveIntentInputs("fulfill", body, readers)) as FulfillInputs;
  const quantity = inputs.is1155 ? BigInt(body.quantity ?? "1") : 1n;
  assertFulfillable(order, quantity);
  if (isNft(order.offerItemType)) await assertSellerStillHolds(order, inputs.is1155, quantity);
  return buildIntent("fulfill", body, inputs, { ...sdkConfig, feeConfig: appFeeConfig(ctx.appId) });
}

function assertFulfillable(order: OnChainOrderDetails, quantity: bigint): void {
  const now = BigInt(Math.floor(Date.now() / 1000));
  if (order.endTime !== 0n && now > order.endTime) throw new IntentRefusal(ORDER_UNAVAILABLE);
  if (order.remainingAmount !== undefined && BigInt(order.remainingAmount) < quantity) throw new IntentRefusal(ORDER_LACKS_QUANTITY);
}

async function assertSellerStillHolds(order: OnChainOrderDetails, is1155: boolean, quantity: bigint): Promise<void> {
  const owner = normalizeAddress("STARKNET", order.offerer);
  const [held] = await readOwnership([
    is1155
      ? { standard: "ERC1155", contractAddress: order.offerToken, tokenId: order.offerIdentifier, owner }
      : { standard: "ERC721", contractAddress: order.offerToken, tokenId: order.offerIdentifier },
  ]);
  if (held?.standard === "ERC1155") {
    if (held.amount === 0n) throw new IntentRefusal(SELLER_NO_LONGER_OWNS);
    if (held.amount < quantity) throw new IntentRefusal(SELLER_LACKS_QUANTITY);
  } else if (held?.owner !== owner) {
    throw new IntentRefusal(SELLER_NO_LONGER_OWNS);
  }
}

export async function buildCancelOrderIntent(body: CancelIntentParams) {
  return buildIntent("cancel", body, await resolveIntentInputs("cancel", body, orderReaders), sdkConfig);
}

export async function buildCounterOfferIntent(body: CounterOfferIntentRequest) {
  const params = withOrderTiming(body);
  return buildIntent("counter-offer", params, await resolveIntentInputs("counter-offer", params, orderReaders), sdkConfig);
}
