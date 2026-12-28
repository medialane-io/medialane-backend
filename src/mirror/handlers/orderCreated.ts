import { type Chain, type Prisma } from "@prisma/client";
import {
  STARKNET_MARKETPLACE_721_CONTRACT,
  STARKNET_MARKETPLACE_1155_CONTRACT,
  getTokenByAddress,
} from "../../config/constants.js";
import { fetchOrderDetails721, fetchOrderDetails1155 } from "../../chainRead/orderDetails.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { ensureCollectionFromActivity } from "../../utils/collection.js";
import { formatAmount } from "../../utils/bigint.js";
import type { ParsedOrderCreated, OnChainOrderDetails } from "../../types/marketplace.js";
import { createLogger } from "../../utils/logger.js";
import { withRetry } from "../../utils/retry.js";

const log = createLogger("handler:orderCreated");

async function applyOrderCreated(
  tx: Prisma.TransactionClient,
  chain: Chain,
  params: {
    orderHash: string;
    details: OnChainOrderDetails;
    blockNumber: bigint;
    txHash: string;
    marketplaceContract: string;
  },
): Promise<string | null> {
  const { orderHash, details, blockNumber, txHash, marketplaceContract } = params;

  const isListing = details.offerItemType === "ERC721" || details.offerItemType === "ERC1155";
  const isBid = details.considerationItemType === "ERC721" || details.considerationItemType === "ERC1155";
  const priceTokenAddress = isBid ? details.offerToken : details.considerationToken;
  const priceRaw = isBid ? details.offerAmount : details.considerationAmount;
  const token = getTokenByAddress(priceTokenAddress);
  const priceFormatted = token ? formatAmount(priceRaw, token.decimals) : priceRaw;
  const currencySymbol = token?.symbol ?? null;
  const nftContract = isListing
    ? details.offerToken
    : isBid
    ? details.considerationToken
    : null;
  const nftTokenId = isListing
    ? details.offerIdentifier
    : isBid
    ? details.considerationIdentifier
    : null;

  const marketplaceService =
    normalizeAddress("STARKNET", marketplaceContract) === normalizeAddress("STARKNET", STARKNET_MARKETPLACE_1155_CONTRACT)
      ? "medialane-marketplace-erc1155"
      : "medialane-marketplace-erc721";

  await tx.order.upsert({
    where: { chain_orderHash: { chain, orderHash } },
    create: {
      chain,
      orderHash,
      offerer: details.offerer,
      offerItemType: details.offerItemType,
      offerToken: details.offerToken,
      offerIdentifier: details.offerIdentifier,

      offerStartAmount: details.offerAmount,
      offerEndAmount: details.offerAmount,
      considerationItemType: details.considerationItemType,
      considerationToken: details.considerationToken,
      considerationIdentifier: details.considerationIdentifier,
      considerationStartAmount: details.considerationAmount,
      considerationEndAmount: details.considerationAmount,
      considerationRecipient: details.considerationRecipient,
      startTime: details.startTime,
      endTime: details.endTime,
      status: "ACTIVE",
      createdBlockNumber: blockNumber,
      createdTxHash: txHash,
      nftContract,
      nftTokenId,
      priceRaw,
      priceFormatted,
      currencySymbol,
      marketplaceContract: normalizeAddress("STARKNET", marketplaceContract),
      marketplaceService,
      ...(details.remainingAmount !== undefined ? { remainingAmount: details.remainingAmount } : {}),
    },
    update: {
      offerer: details.offerer,
      offerItemType: details.offerItemType,
      offerToken: details.offerToken,
      offerIdentifier: details.offerIdentifier,
      considerationItemType: details.considerationItemType,
      considerationToken: details.considerationToken,
      considerationIdentifier: details.considerationIdentifier,
      nftContract,
      nftTokenId,
      priceRaw,
      priceFormatted,
      currencySymbol,
      ...(details.remainingAmount !== undefined ? { remainingAmount: details.remainingAmount } : {}),
    },
  });

  if (isListing && nftContract && nftTokenId) {
    const parentOrderHash = await findCounterOfferParent(tx, details.offerer, nftContract, nftTokenId);
    if (parentOrderHash) {
      await tx.order.update({
        where: { chain_orderHash: { chain, orderHash } },
        data: { parentOrderHash },
      });
      log.info(
        { chain, orderHash, parentOrderHash },
        "Counter-offer order linked to original bid",
      );
    }
  }

  if (nftContract && nftTokenId) {
    const nftStandard = (isListing ? details.offerItemType : details.considerationItemType) as "ERC721" | "ERC1155";
    await ensureCollectionFromActivity(tx, {
      chain,
      contractAddress: nftContract,
      standard: nftStandard,
      blockNumber,
    });

    await tx.token.upsert({
      where: { chain_contractAddress_tokenId: { chain, contractAddress: nftContract, tokenId: nftTokenId } },
      create: { chain, contractAddress: nftContract, tokenId: nftTokenId, metadataStatus: "PENDING" },
      update: {},
    });
  }

  log.debug({ chain, orderHash, nftContract, nftTokenId }, "Order created");
  return nftContract;
}

async function findCounterOfferParent(
  tx: Prisma.TransactionClient,
  offerer: string,
  nftContract: string,
  nftTokenId: string,
): Promise<string | null> {
  const intents = await tx.transactionIntent.findMany({
    where: {
      type: "COUNTER_OFFER",
      requester: offerer,
      status: { in: ["SIGNED", "CONFIRMED"] },
      parentOrderHash: { not: null },
    },
    select: { parentOrderHash: true },
  });
  if (!intents.length) return null;

  const parentHashes = intents.map((i) => i.parentOrderHash!);
  const originalOrder = await tx.order.findFirst({
    where: { orderHash: { in: parentHashes }, nftContract, nftTokenId },
    select: { orderHash: true },
  });
  return originalOrder?.orderHash ?? null;
}

export async function handleOrderCreated(
  event: ParsedOrderCreated,
  tx: Prisma.TransactionClient,
  chain: Chain,
): Promise<string | null> {
  let details: OnChainOrderDetails;
  try {
    details = await withRetry(() => fetchOrderDetails721(event.orderHash), 3, 500);
  } catch (err) {
    log.error(
      { err, orderHash: event.orderHash },
      "Failed to fetch ERC-721 order details from RPC after retries — order will be missing",
    );
    return null;
  }

  return applyOrderCreated(tx, chain, {
    orderHash: event.orderHash,
    details,
    blockNumber: event.blockNumber,
    txHash: event.txHash,
    marketplaceContract: STARKNET_MARKETPLACE_721_CONTRACT,
  });
}

export async function handleOrderCreated1155(
  event: ParsedOrderCreated,
  tx: Prisma.TransactionClient,
  chain: Chain,
): Promise<string | null> {
  const { orderHash, blockNumber, txHash } = event;

  let details: OnChainOrderDetails;
  try {
    details = await withRetry(() => fetchOrderDetails1155(orderHash), 3, 500);
  } catch (err) {
    log.error(
      { err, orderHash },
      "Failed to fetch ERC-1155 order details from RPC after retries — order will be missing",
    );
    return null;
  }

  return applyOrderCreated(tx, chain, {
    orderHash,
    details,
    blockNumber,
    txHash,
    marketplaceContract: STARKNET_MARKETPLACE_1155_CONTRACT,
  });
}
