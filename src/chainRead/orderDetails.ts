import { Contract, type Abi } from "starknet";
import { IPMarketplaceABI } from "@medialane/sdk/starknet";
import { STARKNET_MARKETPLACE_721_CONTRACT, STARKNET_MARKETPLACE_1155_CONTRACT } from "../config/constants.js";
import type { OnChainOrderDetails } from "../types/marketplace.js";
import { callRpc, decodeShortstring, normalizeAddress } from "../utils/starknet.js";

export function assertOrderPopulated(d: OnChainOrderDetails, orderHash: string): void {
  if (BigInt(d.offerer) === 0n || d.offerItemType === "") {
    throw new Error(
      `get_order_details returned an empty order for ${orderHash} — RPC node likely behind the event block; retrying`,
    );
  }
}

export async function fetchOrderDetails721(orderHash: string): Promise<OnChainOrderDetails> {
  const raw = await callRpc((provider) => {
    const contract = new Contract({
      abi: IPMarketplaceABI as Abi,
      address: STARKNET_MARKETPLACE_721_CONTRACT,
      providerOrAccount: provider,
    });
    return contract.get_order_details(orderHash);
  });
  const parsed = parseOrderDetails721(raw);
  assertOrderPopulated(parsed, orderHash);
  return parsed;
}

export async function fetchOrderDetails1155(orderHash: string): Promise<OnChainOrderDetails> {
  const result = await callRpc((provider) =>
    provider.callContract({
      contractAddress: STARKNET_MARKETPLACE_1155_CONTRACT,
      entrypoint: "get_order_details",
      calldata: [orderHash],
    }),
  );
  if (!result || result.length < 15) {
    throw new Error(`get_order_details returned an unexpected response for order ${orderHash}`);
  }
  const details = decodeOrderDetails1155(result);
  assertOrderPopulated(details, orderHash);
  return details;
}

function parseOrderDetails721(raw: any): OnChainOrderDetails {

  const statusVariant: string =
    typeof raw.order_status?.activeVariant === "function"
      ? raw.order_status.activeVariant()
      : "";
  let status: "active" | "fulfilled" | "cancelled" = "active";
  if (statusVariant === "Filled") status = "fulfilled";
  if (statusVariant === "Cancelled") status = "cancelled";

  return {
    offerer: normalizeAddress("STARKNET", raw.offerer.toString()),
    offerItemType: decodeShortstring(raw.offer.item_type),
    offerToken: normalizeAddress("STARKNET", raw.offer.token.toString()),
    offerIdentifier: raw.offer.identifier_or_criteria.toString(),
    offerAmount: raw.offer.amount.toString(),
    considerationItemType: decodeShortstring(raw.consideration.item_type),
    considerationToken: normalizeAddress("STARKNET", raw.consideration.token.toString()),
    considerationIdentifier: raw.consideration.identifier_or_criteria.toString(),
    considerationAmount: raw.consideration.amount.toString(),
    considerationRecipient: normalizeAddress("STARKNET", raw.consideration.recipient.toString()),
    royaltyMaxBps: raw.royalty_max_bps.toString(),
    startTime: BigInt(raw.start_time.toString()),
    endTime: BigInt(raw.end_time.toString()),
    status,
  };
}

function decodeOrderStatus1155(value: string): OnChainOrderDetails["status"] {
  const variant = BigInt(value);
  if (variant === 2n) return "fulfilled";
  if (variant === 3n) return "cancelled";
  return "active";
}

function decodeOrderDetails1155(raw: string[]): OnChainOrderDetails {

  return {
    offerer: normalizeAddress("STARKNET", raw[0]),
    offerItemType: decodeShortstring(raw[1]),
    offerToken: normalizeAddress("STARKNET", raw[2]),
    offerIdentifier: BigInt(raw[3]).toString(),
    offerAmount: BigInt(raw[4]).toString(),
    considerationItemType: decodeShortstring(raw[5]),
    considerationToken: normalizeAddress("STARKNET", raw[6]),
    considerationIdentifier: BigInt(raw[7]).toString(),
    considerationAmount: BigInt(raw[8]).toString(),
    considerationRecipient: normalizeAddress("STARKNET", raw[9]),
    royaltyMaxBps: BigInt(raw[10]).toString(),
    startTime: BigInt(raw[11]),
    endTime: BigInt(raw[12]),

    remainingAmount: BigInt(raw[14]).toString(),
    status: decodeOrderStatus1155(raw[13]),
  };
}
