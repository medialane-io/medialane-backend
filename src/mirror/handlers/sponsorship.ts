import type { CairoOption } from "starknet";
import { IPSponsorshipABI } from "@medialane/sdk/starknet";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { upsertCollectionFromFactory } from "../../utils/collection.js";
import { eventDecoder, field, type DecodedEvent } from "../../utils/abi.js";
import { STARKNET_IP_SPONSORSHIP_CONTRACT } from "../../config/constants.js";
import { createLogger } from "../../utils/logger.js";
import type { RawStarknetEvent } from "../../types/starknet.js";
import type { SourceContext } from "../sources.js";

const log = createLogger("mirror:sponsorship");

const IP_SPONSORSHIP_START_BLOCK = 11896456n;

const decode = eventDecoder(IPSponsorshipABI);

type Fields = Record<string, unknown>;

const unixToDate = (seconds: unknown): Date => new Date(Number(seconds as bigint) * 1000);
const optionalAddress = (value: unknown): string | null => {
  const option = value as CairoOption<bigint>;
  return option.isSome() ? field.address(option.unwrap()) : null;
};
const contractOf = (event: RawStarknetEvent) => normalizeAddress("STARKNET", event.from_address);

async function handleOfferCreated(f: Fields, event: RawStarknetEvent): Promise<void> {
  const contractAddress = contractOf(event);
  const offerId = field.number(f.offer_id);
  await prisma.sponsorshipOffer.upsert({
    where: { chain_contractAddress_offerId: { chain: "STARKNET", contractAddress, offerId } },
    create: {
      chain: "STARKNET", contractAddress, offerId,
      author: field.address(f.author),
      nftContract: field.address(f.nft_contract),
      tokenId: field.number(f.token_id),
      minAmount: field.number(f.min_amount),
      duration: Number(f.duration as bigint),
      paymentToken: field.address(f.payment_token),
      licenseTermsUri: f.license_terms_uri as string,
      transferable: f.transferable as boolean,
      royaltyBps: Number(f.royalty_bps as bigint),
      specificSponsor: optionalAddress(f.specific_sponsor),
      open: true,
      createdAtChain: unixToDate(f.created_at),
    },
    update: {},
  });
}

async function handleOfferStatusUpdated(f: Fields, event: RawStarknetEvent): Promise<void> {
  await prisma.sponsorshipOffer.updateMany({
    where: { chain: "STARKNET", contractAddress: contractOf(event), offerId: field.number(f.offer_id) },
    data: { open: f.open as boolean },
  });
}

async function handleBidPlaced(f: Fields, event: RawStarknetEvent): Promise<void> {
  const contractAddress = contractOf(event);
  const offerId = field.number(f.offer_id);
  const sponsor = field.address(f.sponsor);
  const amount = field.number(f.amount);

  const offer = await prisma.sponsorshipOffer.findUnique({
    where: { chain_contractAddress_offerId: { chain: "STARKNET", contractAddress, offerId } },
    select: { id: true },
  });
  if (!offer) {
    log.warn({ contractAddress, offerId }, "BidPlaced for unknown offer, skipping");
    return;
  }

  await prisma.sponsorshipBid.upsert({
    where: { chain_contractAddress_offerId_sponsor: { chain: "STARKNET", contractAddress, offerId, sponsor } },
    create: { chain: "STARKNET", contractAddress, offerId, sponsor, amount, placedAtChain: unixToDate(f.bid_at) },
    update: { amount, placedAtChain: unixToDate(f.bid_at) },
  });
}

async function handleBidRetracted(f: Fields, event: RawStarknetEvent): Promise<void> {
  await prisma.sponsorshipBid.deleteMany({
    where: { chain: "STARKNET", contractAddress: contractOf(event), offerId: field.number(f.offer_id), sponsor: field.address(f.sponsor) },
  });
}

async function handleSponsorshipAccepted(f: Fields, event: RawStarknetEvent): Promise<void> {
  const contractAddress = contractOf(event);
  const offerId = field.number(f.offer_id);
  await prisma.sponsorshipOffer.updateMany({
    where: { chain: "STARKNET", contractAddress, offerId },
    data: { open: false },
  });
  await prisma.sponsorshipBid.deleteMany({
    where: { chain: "STARKNET", contractAddress, offerId, sponsor: field.address(f.sponsor) },
  });
}

async function handleProposalCreated(f: Fields, event: RawStarknetEvent): Promise<void> {
  const contractAddress = contractOf(event);
  const proposalId = field.number(f.proposal_id);
  const validUntil = Number(f.valid_until as bigint);
  await prisma.sponsorshipProposal.upsert({
    where: { chain_contractAddress_proposalId: { chain: "STARKNET", contractAddress, proposalId } },
    create: {
      chain: "STARKNET", contractAddress, proposalId,
      proposer: field.address(f.proposer),
      nftContract: field.address(f.nft_contract),
      tokenId: field.number(f.token_id),
      amount: field.number(f.amount),
      duration: Number(f.duration as bigint),
      validUntil: validUntil > 0 ? unixToDate(validUntil) : null,
      paymentToken: field.address(f.payment_token),
      licenseTermsUri: f.license_terms_uri as string,
      transferable: f.transferable as boolean,
      royaltyBps: Number(f.royalty_bps as bigint),
      open: true,
      createdAtChain: unixToDate(f.created_at),
    },
    update: {},
  });
}

async function handleProposalClosed(f: Fields, event: RawStarknetEvent): Promise<void> {
  await prisma.sponsorshipProposal.updateMany({
    where: { chain: "STARKNET", contractAddress: contractOf(event), proposalId: field.number(f.proposal_id) },
    data: { open: false, accepted: f.accepted as boolean, closedAtChain: unixToDate(f.closed_at) },
  });
}

type Provenance = Map<string, { offerId?: string; proposalId?: string }>;

async function handleLicenseMinted(f: Fields, event: RawStarknetEvent, provenanceByLicenseId: Provenance): Promise<void> {
  const contractAddress = contractOf(event);
  const tokenId = field.number(f.token_id);
  const provenance = provenanceByLicenseId.get(tokenId) ?? {};
  await prisma.sponsorshipLicense.upsert({
    where: { chain_contractAddress_tokenId: { chain: "STARKNET", contractAddress, tokenId } },
    create: {
      chain: "STARKNET", contractAddress, tokenId,
      author: field.address(f.author),
      recipient: field.address(f.recipient),
      assetContract: field.address(f.asset_contract),
      assetTokenId: field.number(f.asset_token_id),
      expiresAt: unixToDate(f.expires_at),
      transferable: f.transferable as boolean,
      royaltyBps: Number(f.royalty_bps as bigint),
      licenseTermsUri: f.license_terms_uri as string,
      offerId: provenance.offerId ?? null,
      proposalId: provenance.proposalId ?? null,
      mintedAtChain: unixToDate(f.minted_at),
    },
    update: {},
  });
}

type Handler = (fields: Fields, event: RawStarknetEvent, provenance: Provenance) => Promise<void>;

const HANDLERS: Record<string, Handler> = {
  OfferCreated: handleOfferCreated,
  OfferStatusUpdated: handleOfferStatusUpdated,
  BidPlaced: handleBidPlaced,
  BidRetracted: handleBidRetracted,
  SponsorshipAccepted: handleSponsorshipAccepted,
  ProposalCreated: handleProposalCreated,
  ProposalClosed: handleProposalClosed,
  LicenseMinted: handleLicenseMinted,
};

// A license minted in the same range as its acceptance takes its offer or proposal from that acceptance.
function provenanceOf(decoded: Array<DecodedEvent | null>): Provenance {
  const provenance: Provenance = new Map();
  for (const e of decoded) {
    if (e?.name === "SponsorshipAccepted") provenance.set(field.number(e.fields.license_id), { offerId: field.number(e.fields.offer_id) });
    if (e?.name === "ProposalAccepted") provenance.set(field.number(e.fields.license_id), { proposalId: field.number(e.fields.proposal_id) });
  }
  return provenance;
}

// Events are applied in order; a failure stops the range so the source reads it again from its cursor.
export async function applySponsorship(events: RawStarknetEvent[], ctx: SourceContext): Promise<void> {
  if (events.length === 0) return;

  const contractAddress = normalizeAddress("STARKNET", STARKNET_IP_SPONSORSHIP_CONTRACT);

  await upsertCollectionFromFactory(prisma, {
    chain: "STARKNET",
    contractAddress,
    service: "ip-sponsorship",
    standard: "ERC721",
    startBlock: IP_SPONSORSHIP_START_BLOCK,
  });
  ctx.affectedContracts.add(contractAddress);

  const decoded = events.map(decode);
  const provenance = provenanceOf(decoded);
  for (const [i, event] of events.entries()) {
    const e = decoded[i];
    const handle = e && HANDLERS[e.name];
    if (!handle) continue;
    try {
      await handle(e.fields, event, provenance);
    } catch (err) {
      log.error({ err, txHash: event.transaction_hash, event: e.name }, "sponsorship event handler failed");
      throw err;
    }
  }
}
