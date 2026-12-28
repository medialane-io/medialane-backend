import type { Chain, Prisma, RemixOffer, RemixOfferStatus } from "@prisma/client";
import prisma from "../db/client.js";
import { findTransferTo } from "../mirror/parser.js";
import { createLogger } from "../utils/logger.js";
import { Refusal } from "../utils/refusal.js";
import { normalizeAddress } from "../utils/starknet.js";
import { fetchReceiptEvents, verifyTransactionSucceeded } from "../utils/txVerifier.js";
import { remixLinkDeps } from "./chain.js";
import { openLicenseTerms, verifyRemixLink, type TokenAttribute } from "./rules.js";

const log = createLogger("remix:offers");

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTO_OFFER_DAYS = 7;
const SELF_REMIX_DAYS = 365;
const NO_CURRENCY = "0x0000000000000000000000000000000000000000000000000000000000000000";

const AWAITING_ANSWER: RemixOfferStatus[] = ["PENDING", "AUTO_PENDING"];
const ACTIVE: RemixOfferStatus[] = [...AWAITING_ANSWER, "APPROVED"];

const daysFrom = (date: Date, days: number) => new Date(date.getTime() + days * DAY_MS);

export interface TokenRef {
  originalContract: string;
  originalTokenId: string;
}

export interface LicenseTerms {
  licenseType: string;
  commercial: boolean;
  derivatives: boolean;
  royaltyPct?: number;
}

function tokenAt(chain: Chain, ref: TokenRef): TokenRef {
  return { originalContract: normalizeAddress(chain, ref.originalContract), originalTokenId: ref.originalTokenId };
}

const tokenWhere = (token: TokenRef) => ({ contractAddress: token.originalContract, tokenId: token.originalTokenId });

async function holderOf(chain: Chain, token: TokenRef): Promise<string> {
  const balance = await prisma.tokenBalance.findFirst({ where: { ...tokenWhere(token), amount: { not: "0" } }, select: { owner: true } });
  if (!balance?.owner) throw new Refusal(422, "Token owner unknown");
  return normalizeAddress(chain, balance.owner);
}

/** One active offer per person and token. */
async function openOffer(data: Prisma.RemixOfferUncheckedCreateInput & { requesterAddress: string }): Promise<RemixOffer> {
  const { originalContract, originalTokenId, requesterAddress } = data;
  const offer = await prisma.$transaction(async (tx) => {
    const existing = await tx.remixOffer.findFirst({
      where: { originalContract, originalTokenId, requesterAddress, status: { in: ACTIVE } },
    });
    if (existing) throw new Refusal(409, "Active offer already exists");
    return tx.remixOffer.create({ data });
  });
  log.info({ id: offer.id, status: offer.status, requesterAddress, creatorAddress: offer.creatorAddress }, "Remix offer created");
  return offer;
}

export async function proposeOffer(
  chain: Chain,
  requesterAddress: string,
  input: TokenRef & LicenseTerms & { proposedPrice: string; proposedCurrency?: string; message?: string; expiresInDays: number },
): Promise<RemixOffer> {
  const token = tokenAt(chain, input);
  if (!(await prisma.token.findFirst({ where: tokenWhere(token), select: { id: true } }))) {
    throw new Refusal(404, "Token not found or not yet indexed");
  }
  const creatorAddress = await holderOf(chain, token);
  if (requesterAddress === creatorAddress) throw new Refusal(400, "Use the self-remix endpoint for your own tokens");

  return openOffer({
    status: "PENDING",
    ...token,
    creatorAddress,
    requesterAddress,
    message: input.message,
    proposedPrice: input.proposedPrice,
    proposedCurrency: input.proposedCurrency ? normalizeAddress(chain, input.proposedCurrency) : "",
    licenseType: input.licenseType,
    commercial: input.commercial,
    derivatives: input.derivatives,
    royaltyPct: input.royaltyPct,
    expiresAt: daysFrom(new Date(), input.expiresInDays),
  });
}

/** Asks for the remix on the open license written on the token, at its price. */
export async function requestOpenLicense(chain: Chain, requesterAddress: string, input: TokenRef): Promise<RemixOffer> {
  const token = tokenAt(chain, input);
  const row = await prisma.token.findFirst({ where: tokenWhere(token), select: { attributes: true } });
  if (!row) throw new Refusal(422, "Token not found or not yet indexed");
  if (!row.attributes) throw new Refusal(422, "Token has no metadata attributes");
  const terms = openLicenseTerms(row.attributes as unknown as TokenAttribute[]);
  const creatorAddress = await holderOf(chain, token);
  if (requesterAddress === creatorAddress) throw new Refusal(400, "You own this token; use the self-remix endpoint");

  return openOffer({
    status: "AUTO_PENDING",
    ...token,
    creatorAddress,
    requesterAddress,
    ...terms,
    expiresAt: daysFrom(new Date(), AUTO_OFFER_DAYS),
  });
}

export async function recordSelfRemix(
  chain: Chain,
  walletAddress: string,
  input: TokenRef & LicenseTerms & { remixContract: string; remixTokenId: string; txHash: string },
): Promise<RemixOffer> {
  const token = tokenAt(chain, input);
  const held = await prisma.tokenBalance.findFirst({
    where: { ...tokenWhere(token), owner: walletAddress, amount: { not: "0" } },
    select: { id: true },
  });
  if (!held) {
    const known = await prisma.token.findFirst({ where: tokenWhere(token), select: { id: true } });
    throw known ? new Refusal(403, "You do not own this token") : new Refusal(404, "Token not found");
  }

  const remixContract = normalizeAddress(chain, input.remixContract);
  const { remixTokenId, txHash } = input;
  if ((await verifyTransactionSucceeded(txHash)).status !== "CONFIRMED") {
    throw new Refusal(400, "That mint could not be verified onchain. Please try again.");
  }
  if (!findTransferTo(await fetchReceiptEvents(txHash), { contractAddress: remixContract, tokenId: remixTokenId, to: walletAddress })) {
    throw new Refusal(400, "Transaction does not show this token minted to your wallet on the claimed remix contract");
  }

  const offer = await prisma.remixOffer.create({
    data: {
      status: "SELF_MINTED",
      ...token,
      creatorAddress: walletAddress,
      proposedPrice: "0",
      proposedCurrency: NO_CURRENCY,
      licenseType: input.licenseType,
      commercial: input.commercial,
      derivatives: input.derivatives,
      royaltyPct: input.royaltyPct,
      remixContract,
      remixTokenId,
      expiresAt: daysFrom(new Date(), SELF_REMIX_DAYS),
    },
  });
  log.info({ id: offer.id, walletAddress }, "Self-remix recorded");
  return offer;
}

const ANSWERS = {
  confirm: { by: "creator", field: "creatorAddress" },
  reject: { by: "creator", field: "creatorAddress" },
  extend: { by: "requester", field: "requesterAddress" },
} as const;

/** The offer, when this wallet may still take this action on it. */
async function openOfferFor(action: keyof typeof ANSWERS, id: string, walletAddress: string): Promise<RemixOffer> {
  const { by, field } = ANSWERS[action];
  const offer = await findOffer(id);
  if (offer[field] !== walletAddress) throw new Refusal(403, `Only the ${by} can ${action} this offer`);
  if (!AWAITING_ANSWER.includes(offer.status)) throw new Refusal(409, `Cannot ${action} offer with status ${offer.status}`);
  return offer;
}

async function updateOffer(id: string, data: Prisma.RemixOfferUpdateInput, done: string): Promise<RemixOffer> {
  const offer = await prisma.remixOffer.update({ where: { id }, data });
  log.info({ id, ...data }, done);
  return offer;
}

export async function confirmOffer(
  chain: Chain,
  id: string,
  walletAddress: string,
  input: { remixContract: string; remixTokenId: string; approvedCollection: string; orderHash: string },
): Promise<RemixOffer> {
  await openOfferFor("confirm", id, walletAddress);
  const { remixTokenId, orderHash } = input;
  const remixContract = normalizeAddress(chain, input.remixContract);
  const verdict = await verifyRemixLink(remixLinkDeps, walletAddress, { remixContract, remixTokenId, orderHash });
  if (!verdict.ok) throw new Refusal(verdict.status, verdict.error);

  const approvedCollection = normalizeAddress(chain, input.approvedCollection);
  return updateOffer(id, { status: "APPROVED", remixContract, remixTokenId, approvedCollection, orderHash }, "Remix offer confirmed");
}

export async function rejectOffer(id: string, walletAddress: string): Promise<RemixOffer> {
  await openOfferFor("reject", id, walletAddress);
  return updateOffer(id, { status: "REJECTED" }, "Remix offer rejected");
}

export async function extendOffer(id: string, walletAddress: string, days: number): Promise<RemixOffer> {
  const { expiresAt } = await openOfferFor("extend", id, walletAddress);
  const now = new Date();
  return updateOffer(id, { expiresAt: daysFrom(expiresAt > now ? expiresAt : now, days) }, "Remix offer extended");
}

export async function findOffer(id: string): Promise<RemixOffer> {
  const offer = await prisma.remixOffer.findUnique({ where: { id } });
  if (!offer) throw new Refusal(404, "Offer not found");
  return offer;
}

export async function listOffers(
  walletAddress: string,
  { role, status, page, limit }: { role: "creator" | "requester"; status?: string; page: number; limit: number },
): Promise<{ offers: RemixOffer[]; total: number }> {
  const where: Prisma.RemixOfferWhereInput = {
    ...(role === "creator" ? { creatorAddress: walletAddress } : { requesterAddress: walletAddress }),
    ...(status ? { status: status as RemixOfferStatus } : {}),
  };
  const [offers, total] = await Promise.all([
    prisma.remixOffer.findMany({ where, orderBy: { createdAt: "desc" }, skip: (page - 1) * limit, take: limit }),
    prisma.remixOffer.count({ where }),
  ]);
  return { offers, total };
}
