import {
  buildIntent,
  resolveIntentInputs,
  ORDER_START_DELAY_SECONDS,
  ORDER_START_WINDOW_SECONDS,
  type CancelIntentParams,
  type CounterOfferIntentParams,
  type FulfillInputs,
  type ListingIntentParams,
  type OfferIntentParams,
} from "@medialane/sdk/starknet";
import { appFeeConfig, type IntentBuildContext } from "./fee.js";
import { sdkConfig } from "./sdkConfig.js";
import { chainReaders, openOrder, ORDER_UNAVAILABLE, toIntentOrder } from "./readers.js";
import type { FulfillOrderIntentBody } from "../../types/intents.js";
import { readOwnership } from "../../chainRead/ownership.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { IntentRefusal } from "./refusal.js";
import type { OnChainOrderDetails } from "../../types/marketplace.js";
import { generateSalt } from "./shared.js";


type OrderTimingRequest = { salt?: string; startTime?: number };
type ListingIntentRequest = Omit<ListingIntentParams, "salt" | "startTime"> & OrderTimingRequest;
type OfferIntentRequest = Omit<OfferIntentParams, "salt" | "startTime"> & OrderTimingRequest;
type CounterOfferIntentRequest = Omit<CounterOfferIntentParams, "salt" | "startTime"> & OrderTimingRequest;

const ORDER_LACKS_QUANTITY = "This order has fewer items left than requested.";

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
  return buildIntent("listing", params, await resolveIntentInputs("listing", params, chainReaders), sdkConfig);
}

export async function buildMakeOfferIntent(body: OfferIntentRequest) {
  const params = withOrderTiming(body);
  return buildIntent("offer", params, await resolveIntentInputs("offer", params, chainReaders), sdkConfig);
}

const isNft = (itemType: string) => itemType === "ERC721" || itemType === "ERC1155";

export async function buildFulfillOrderIntent(body: FulfillOrderIntentBody, ctx: IntentBuildContext = { appId: "" }) {
  const order = await openOrder(body.orderHash);
  if (!order) throw new IntentRefusal(ORDER_UNAVAILABLE);
  const readers = { ...chainReaders, orderOf: async () => toIntentOrder(order) };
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
  return buildIntent("cancel", body, await resolveIntentInputs("cancel", body, chainReaders), sdkConfig);
}

export async function buildCounterOfferIntent(body: CounterOfferIntentRequest) {
  const params = withOrderTiming(body);
  return buildIntent("counter-offer", params, await resolveIntentInputs("counter-offer", params, chainReaders), sdkConfig);
}
