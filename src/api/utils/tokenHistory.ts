import type { Chain, Prisma, PrismaClient } from "@prisma/client";
import { ZERO_ADDRESS } from "../../config/constants.js";
import { MAX_FEED_DEPTH } from "../routes/activities.feed.js";
import { SALE_ORDER_WHERE } from "./orderSale.js";

type Db = Pick<PrismaClient, "transfer" | "order" | "orderFill">;

/**
 * One asset's transfers, sales and orders, newest first. Every page is cut from the merged list,
 * so each event appears once and `total` counts them all.
 */
export async function tokenHistory(
  db: Db,
  asset: { chain: Chain; contract: string; tokenId: string },
  { skip, limit }: { skip: number; limit: number },
) {
  const { chain, contract, tokenId } = asset;
  const ofAsset = { chain, nftContract: contract, nftTokenId: tokenId };
  const sales = await db.orderFill.findMany({ where: ofAsset, select: { txHash: true }, distinct: ["txHash"] });

  const transferWhere: Prisma.TransferWhereInput = { chain, contractAddress: contract, tokenId, txHash: { notIn: sales.map((s) => s.txHash) } };
  const orderWhere: Prisma.OrderWhereInput = { ...ofAsset, NOT: [SALE_ORDER_WHERE] };
  const take = skip + limit;
  const newest = { orderBy: { createdAt: "desc" as const }, take };
  const tooDeep = take > MAX_FEED_DEPTH;

  const [transfers, orders, fills, ...counts] = await Promise.all([
    tooDeep ? [] : db.transfer.findMany({ where: transferWhere, ...newest }),
    tooDeep ? [] : db.order.findMany({ where: orderWhere, ...newest }),
    tooDeep ? [] : db.orderFill.findMany({ where: ofAsset, ...newest }),
    db.transfer.count({ where: transferWhere }),
    db.order.count({ where: orderWhere }),
    db.orderFill.count({ where: ofAsset }),
  ]);

  const data = [
    ...transfers.map((t) => ({
      type: t.fromAddress === ZERO_ADDRESS ? "mint" : "transfer",
      from: t.fromAddress === ZERO_ADDRESS ? null : t.fromAddress,
      to: t.toAddress,
      amount: t.amount,
      blockNumber: t.blockNumber.toString(),
      txHash: t.txHash,
      timestamp: t.createdAt,
    })),
    ...fills.map((fill) => ({
      type: "sale",
      orderHash: fill.orderHash,
      price: { raw: fill.priceRaw, formatted: fill.priceFormatted, currency: fill.currencySymbol },
      fulfiller: fill.fulfiller,
      amount: fill.quantity,
      txHash: fill.txHash,
      timestamp: fill.createdAt,
    })),
    ...orders.map((o) => ({
      type: o.status !== "ACTIVE" ? "cancelled" : o.offerItemType === "ERC20" ? "offer" : "listing",
      orderHash: o.orderHash,
      price: { raw: o.priceRaw, formatted: o.priceFormatted, currency: o.currencySymbol },
      offerer: o.offerer,
      fulfiller: o.fulfiller,
      txHash: o.createdTxHash,
      timestamp: o.createdAt,
    })),
  ]
    .sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())
    .slice(skip, take);

  return { data, total: counts.reduce((sum, n) => sum + n, 0) };
}
