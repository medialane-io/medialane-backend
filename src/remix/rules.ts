import { parseAmount } from "@medialane/sdk";
import { SUPPORTED_TOKENS } from "../config/constants.js";
import type { OnChainOrderDetails } from "../types/marketplace.js";
import { Refusal } from "../utils/refusal.js";

export type RemixStandard = "ERC721" | "ERC1155";

export interface RemixLink {
  remixContract: string;
  remixTokenId: string;
  orderHash: string;
}

export interface RemixLinkDeps {
  collectionStandard(contract: string): Promise<RemixStandard | null>;
  ownsToken(contract: string, tokenId: string, owner: string, standard: RemixStandard): Promise<boolean>;
  orderDetails(orderHash: string, standard: RemixStandard): Promise<OnChainOrderDetails>;
}

export type RemixLinkVerdict = { ok: true } | { ok: false; status: 403 | 422 | 503; error: string };

export function isParticipant(
  offer: { creatorAddress: string; requesterAddress: string | null },
  callerWallet?: string,
): boolean {
  return callerWallet !== undefined && (offer.creatorAddress === callerWallet || offer.requesterAddress === callerWallet);
}

const RETRY = "Could not verify this on-chain, please retry";

function parseTokenId(value: string): bigint | null {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}

function sameTokenId(a: string, b: string): boolean {
  const left = parseTokenId(a);
  return left !== null && left === parseTokenId(b);
}

export async function verifyRemixLink(
  deps: RemixLinkDeps,
  caller: string,
  link: RemixLink,
): Promise<RemixLinkVerdict> {
  if (parseTokenId(link.remixTokenId) === null) {
    return { ok: false, status: 422, error: "Invalid remix token id" };
  }

  const standard = await deps.collectionStandard(link.remixContract);
  if (!standard) return { ok: false, status: 422, error: "Remix collection not found" };

  let owns: boolean;
  let order: OnChainOrderDetails;
  try {
    owns = await deps.ownsToken(link.remixContract, link.remixTokenId, caller, standard);
    if (!owns) return { ok: false, status: 403, error: "You do not hold this remix token" };
    order = await deps.orderDetails(link.orderHash, standard);
  } catch {
    return { ok: false, status: 503, error: RETRY };
  }

  if (order.offerer !== caller) return { ok: false, status: 403, error: "That listing is not yours" };
  if (order.offerToken !== link.remixContract || !sameTokenId(order.offerIdentifier, link.remixTokenId)) {
    return { ok: false, status: 422, error: "That listing is not for this remix token" };
  }
  return { ok: true };
}

const DECIMAL_AMOUNT = /^(\d[\d,]*(\.\d+)?|\.\d+)$/;

export function parseLicensePrice(value: string): { price: string; currencyAddress: string } | null {
  const parts = value.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  const [amount, symbol] = parts;
  const token = SUPPORTED_TOKENS.find((t) => t.symbol.toUpperCase() === symbol.toUpperCase());
  if (!token || !DECIMAL_AMOUNT.test(amount)) return null;
  return { price: parseAmount(amount, token.decimals), currencyAddress: token.address };
}

export interface TokenAttribute {
  trait_type: string;
  value: string;
}

const OPEN_LICENSES = ["CC0", "CC BY", "CC BY-SA", "CC BY-NC"];

/** The remix terms written on an openly licensed token. */
export function openLicenseTerms(attributes: TokenAttribute[]) {
  const valueOf = (trait: string) => attributes.find((a) => a.trait_type === trait)?.value;

  const licenseType = valueOf("License");
  if (!licenseType || !OPEN_LICENSES.includes(licenseType)) throw new Refusal(422, "Token does not have an open license");
  const written = attributes.find((a) => a.trait_type === "License Price");
  if (!written) throw new Refusal(422, "Token has no License Price attribute");
  const price = parseLicensePrice(written.value);
  if (!price) {
    throw new Refusal(422, `Invalid License Price format: "${written.value}". Expected "<amount> <SYMBOL>" e.g. "0.5 STRK"`);
  }

  return {
    licenseType,
    proposedPrice: price.price,
    proposedCurrency: price.currencyAddress,
    commercial: valueOf("Commercial Use")?.toLowerCase() === "yes",
    derivatives: valueOf("Derivatives")?.toLowerCase() !== "no",
    royaltyPct: parseInt(valueOf("Royalty")?.replace("%", "") ?? "", 10) || undefined,
  };
}
