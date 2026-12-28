import {
  createSponsorshipReaders,
  readDrop,
  readNextEditionId,
  type IntentOrder,
  type IntentReaders,
} from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { fetchOrderDetails721, fetchOrderDetails1155 } from "../../chainRead/orderDetails.js";
import type { OnChainOrderDetails } from "../../types/marketplace.js";
import { callRpc } from "../../utils/starknet.js";
import { IntentRefusal } from "./refusal.js";
import { fetchCounter, fetchCounter1155, fetchRoyaltyMaxBps } from "./shared.js";

export const ORDER_UNAVAILABLE = "This order is no longer available.";

async function chainOrder(orderHash: string): Promise<OnChainOrderDetails | null> {
  const row = await prisma.order.findUnique({
    where: { chain_orderHash: { chain: "STARKNET", orderHash } },
    select: { offerItemType: true, considerationItemType: true },
  });
  if (!row) return null;
  const is1155 = row.offerItemType === "ERC1155" || row.considerationItemType === "ERC1155";
  return is1155 ? fetchOrderDetails1155(orderHash) : fetchOrderDetails721(orderHash);
}

export async function openOrder(orderHash: string): Promise<OnChainOrderDetails | null> {
  const order = await chainOrder(orderHash);
  if (order && order.status !== "active") throw new IntentRefusal(ORDER_UNAVAILABLE);
  return order;
}

export function toIntentOrder(order: OnChainOrderDetails): IntentOrder {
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

/** What the backend reads from the chain to build an intent. */
export const chainReaders: IntentReaders = {
  counterOf: (offerer, standard) => (standard === "ERC1155" ? fetchCounter1155(offerer) : fetchCounter(offerer)),
  royaltyCapOf: fetchRoyaltyMaxBps,
  async orderOf(orderHash) {
    const order = await openOrder(orderHash);
    return order && toIntentOrder(order);
  },
  nextEditionId: (collection) => callRpc((provider) => readNextEditionId(provider, collection)),
  dropOf: (collection) => callRpc((provider) => readDrop(provider, collection)),
  sponsorshipBidPayment: (offerId, sponsor) =>
    callRpc((provider) => createSponsorshipReaders(provider).sponsorshipBidPayment(offerId, sponsor)),
  sponsorshipProposalPayment: (proposalId) =>
    callRpc((provider) => createSponsorshipReaders(provider).sponsorshipProposalPayment(proposalId)),
};
