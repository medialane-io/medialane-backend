import { Hono, type Context } from "hono";
import { z } from "zod";
import type { RemixOffer } from "@prisma/client";
import { getTokenByAddress } from "../../config/constants.js";
import {
  confirmOffer,
  extendOffer,
  findOffer,
  listOffers,
  proposeOffer,
  recordSelfRemix,
  rejectOffer,
  requestOpenLicense,
} from "../../remix/offers.js";
import { isParticipant } from "../../remix/rules.js";
import type { AppEnv } from "../../types/hono.js";
import { formatAmount } from "../../utils/bigint.js";
import { chainScope } from "../http/chain.js";
import { badRequest } from "../http/errors.js";
import { validated } from "../http/validate.js";
import { identityAuth, identityAuthWalletOptional } from "../middleware/identityAuth.js";

const remixOffers = new Hono<AppEnv>();

const createOfferSchema = z.object({
  originalContract: z.string().min(1),
  originalTokenId: z.string().min(1),
  proposedPrice: z.string().min(1),
  proposedCurrency: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/, "Invalid currency address").optional(),
  licenseType: z.string().min(1),
  commercial: z.boolean().default(false),
  derivatives: z.boolean().default(true),
  royaltyPct: z.number().int().min(0).max(100).optional(),
  message: z.string().optional(),
  expiresInDays: z.number().int().min(1).default(7),
});

const autoOfferSchema = z.object({
  originalContract: z.string().min(1),
  originalTokenId: z.string().min(1),
});

const selfConfirmSchema = z.object({
  originalContract: z.string().min(1),
  originalTokenId: z.string().min(1),
  remixContract: z.string().min(1),
  remixTokenId: z.string().min(1),
  txHash: z.string().min(1),
  licenseType: z.string().min(1),
  commercial: z.boolean().default(false),
  derivatives: z.boolean().default(true),
  royaltyPct: z.number().int().min(0).max(100).optional(),
});

const confirmSchema = z.object({
  remixContract: z.string().min(1),
  remixTokenId: z.string().min(1),
  approvedCollection: z.string().min(1),
  orderHash: z.string().min(1),
});

const listSchema = z.object({
  role: z.enum(["creator", "requester"]).default("creator"),
  status: z.string().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

function serializeOffer(offer: RemixOffer, callerWallet?: string) {
  const participant = isParticipant(offer, callerWallet);

  let price: object | undefined;
  if (participant && offer.proposedPrice && offer.proposedCurrency) {
    const token = getTokenByAddress(offer.proposedCurrency);
    price = token
      ? {
          raw: offer.proposedPrice,
          formatted: formatAmount(offer.proposedPrice, token.decimals),
          currency: token.symbol,
          decimals: token.decimals,
        }
      : { raw: offer.proposedPrice, formatted: offer.proposedPrice, currency: "TOKEN", decimals: 18 };
  }

  return {
    id: offer.id,
    status: offer.status,
    originalContract: offer.originalContract,
    originalTokenId: offer.originalTokenId,
    creatorAddress: offer.creatorAddress,
    requesterAddress: offer.requesterAddress,
    licenseType: offer.licenseType,
    commercial: offer.commercial,
    derivatives: offer.derivatives,
    royaltyPct: offer.royaltyPct,
    ...(participant ? { price, message: offer.message } : {}),
    approvedCollection: offer.approvedCollection,
    remixContract: offer.remixContract,
    remixTokenId: offer.remixTokenId,
    orderHash: offer.orderHash,
    createdAt: offer.createdAt,
    expiresAt: offer.expiresAt,
    updatedAt: offer.updatedAt,
  };
}

const callerWallet = (c: Context) => c.get("walletAddress") as string;

remixOffers.post("/", identityAuth, validated("json", createOfferSchema), chainScope(), async (c) => {
  const offer = await proposeOffer(c.get("chain"), callerWallet(c), c.req.valid("json"));
  return c.json({ data: serializeOffer(offer, callerWallet(c)) }, 201);
});

remixOffers.post("/auto", identityAuth, validated("json", autoOfferSchema), chainScope(), async (c) => {
  const offer = await requestOpenLicense(c.get("chain"), callerWallet(c), c.req.valid("json"));
  return c.json({ data: serializeOffer(offer, callerWallet(c)) }, 201);
});

remixOffers.post("/self/confirm", identityAuth, validated("json", selfConfirmSchema), chainScope(), async (c) => {
  const offer = await recordSelfRemix(c.get("chain"), callerWallet(c), c.req.valid("json"));
  return c.json({ data: serializeOffer(offer, callerWallet(c)) }, 201);
});

remixOffers.post("/:id/confirm", identityAuth, validated("json", confirmSchema), chainScope(), async (c) => {
  const offer = await confirmOffer(c.get("chain"), c.req.param("id"), callerWallet(c), c.req.valid("json"));
  return c.json({ data: serializeOffer(offer, callerWallet(c)) });
});

remixOffers.post("/:id/reject", identityAuth, chainScope(), async (c) => {
  const offer = await rejectOffer(c.req.param("id"), callerWallet(c));
  return c.json({ data: serializeOffer(offer, callerWallet(c)) });
});

remixOffers.post("/:id/extend", identityAuth, chainScope(), async (c) => {
  const body = await c.req.json().catch(() => null);
  const days = Number(body?.days);
  if (!days || days < 1 || days > 30) throw badRequest("days must be between 1 and 30");
  const offer = await extendOffer(c.req.param("id"), callerWallet(c), days);
  return c.json({ data: serializeOffer(offer, callerWallet(c)) });
});

remixOffers.get("/", identityAuth, validated("query", listSchema), chainScope(), async (c) => {
  const query = c.req.valid("query");
  const { offers, total } = await listOffers(callerWallet(c), query);
  return c.json({
    data: offers.map((offer) => serializeOffer(offer, callerWallet(c))),
    meta: { page: query.page, limit: query.limit, total },
  });
});

/** Anyone can read an offer. Only its two sides see the price and the message. */
remixOffers.get("/:id", chainScope(), async (c) => {
  if (c.req.header("Authorization")?.startsWith("Bearer ")) {
    await identityAuthWalletOptional(c, async () => {}).catch(() => {});
  }
  return c.json({ data: serializeOffer(await findOffer(c.req.param("id")), c.get("walletAddress") as string | undefined) });
});

export default remixOffers;
