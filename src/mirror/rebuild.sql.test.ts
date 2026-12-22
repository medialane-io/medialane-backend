import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";
import { num, shortString } from "starknet";
import { CreatorCoinFactoryABI, IPSponsorshipABI, POPFactoryABI } from "@medialane/sdk/starknet";
import { normalizeAddress } from "../utils/starknet.js";
import { STARKNET_IP_SPONSORSHIP_CONTRACT } from "../config/constants.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import { emitEvent as emit } from "../../test/chainEvents.js";

// Projections are rebuilt from the chain: the same chain history, read in one range, read block by block into
// empty tables, or read again on top of what is there, leaves the same rows.

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

const actualWorker = await import("../orchestrator/worker.js");
mock.module("../orchestrator/worker.js", () => ({ ...actualWorker, worker: { enqueue: () => {} } }));

describe.skipIf(!databaseUrl)("projections rebuild from the chain", () => {
  let prisma: PrismaClient;
  let apply: (sourceId: string, events: RawStarknetEvent[]) => Promise<void>;

  const unique = BigInt(Date.now()) * 1000n;
  const address = (n: bigint) => normalizeAddress("STARKNET", num.toHex(unique * 16n + n));
  const sponsorship = normalizeAddress("STARKNET", STARKNET_IP_SPONSORSHIP_CONTRACT);
  const [author, sponsorA, sponsorB, asset, usdc, popCollection, coin] = [1n, 2n, 3n, 4n, 5n, 6n, 7n].map(address);
  const offerId = (unique + 1n).toString();
  const proposalId = (unique + 2n).toString();
  const [offerLicense, proposalLicense] = [(unique + 3n).toString(), (unique + 4n).toString()];

  const offer = (block: number, name: string, values: Record<string, unknown>) =>
    ({ source: "ip-sponsorship", event: emit(IPSponsorshipABI, sponsorship, name, { offer_id: offerId, ...values }, block) });
  const proposal = (block: number, name: string, values: Record<string, unknown>) =>
    ({ source: "ip-sponsorship", event: emit(IPSponsorshipABI, sponsorship, name, { proposal_id: proposalId, ...values }, block) });
  const license = (block: number, tokenId: string, recipient: string) => ({
    source: "ip-sponsorship",
    event: emit(IPSponsorshipABI, sponsorship, "LicenseMinted", {
      token_id: tokenId, recipient, author, asset_contract: asset, asset_token_id: 7, expires_at: 2_000_000_000,
      transferable: true, royalty_bps: 250, license_terms_uri: "ipfs://licença — 商標", minted_at: 1_700_000_000 + block,
    }, block),
  });

  const history = [
    { source: "factory:pop", event: emit(POPFactoryABI, address(8n), "CollectionCreated", {
      collection_id: unique, organizer: author, collection_address: popCollection,
      name: "Coleção ao vivo 🎵", symbol: "LIVE", base_uri: "ipfs://pop/", claim_end_time: 0,
    }, 1) },
    { source: "factory:creator-coin", event: emit(CreatorCoinFactoryABI, address(9n), "CreatorCoinCreated", {
      owner: author, name: shortString.encodeShortString("Bassline"), symbol: shortString.encodeShortString("BASS"),
      initial_supply: 10n ** 24n, creator_coin_address: coin,
    }, 1) },
    offer(2, "OfferCreated", {
      author, nft_contract: asset, token_id: 7, min_amount: 100, duration: 86_400, payment_token: usdc,
      license_terms_uri: "ipfs://terms", transferable: true, royalty_bps: 250, specific_sponsor: null, created_at: 1_700_000_002,
    }),
    offer(2, "BidPlaced", { sponsor: sponsorA, amount: 100, bid_at: 1_700_000_002 }),
    offer(3, "BidPlaced", { sponsor: sponsorB, amount: 120, bid_at: 1_700_000_003 }),
    offer(3, "BidPlaced", { sponsor: sponsorA, amount: 150, bid_at: 1_700_000_003 }),
    offer(4, "BidRetracted", { sponsor: sponsorB, retracted_at: 1_700_000_004 }),
    offer(5, "SponsorshipAccepted", { license_id: offerLicense, sponsor: sponsorA, author, amount: 150, expires_at: 2_000_000_000 }),
    license(5, offerLicense, sponsorA),
    proposal(6, "ProposalCreated", {
      proposer: sponsorB, nft_contract: asset, token_id: 7, amount: 300, duration: 86_400, valid_until: 0, payment_token: usdc,
      license_terms_uri: "ipfs://proposal", transferable: false, royalty_bps: 0, created_at: 1_700_000_006,
    }),
    proposal(7, "ProposalAccepted", { license_id: proposalLicense, sponsor: sponsorB, author, amount: 300, expires_at: 2_000_000_000 }),
    proposal(7, "ProposalClosed", { accepted: true, closed_at: 1_700_000_007 }),
    license(7, proposalLicense, sponsorB),
  ];
  const SOURCES = [...new Set(history.map((h) => h.source))];

  async function read(ranges: number[][]): Promise<void> {
    for (const [from, to] of ranges) {
      for (const source of SOURCES) {
        await apply(source, history.filter((h) => h.source === source && h.event.block_number >= from! && h.event.block_number <= to!).map((h) => h.event));
      }
    }
  }

  const scope = {
    offers: { chain: "STARKNET" as const, contractAddress: sponsorship, offerId },
    proposals: { chain: "STARKNET" as const, contractAddress: sponsorship, proposalId },
    licenses: { chain: "STARKNET" as const, contractAddress: sponsorship, tokenId: { in: [offerLicense, proposalLicense] } },
    collections: { chain: "STARKNET" as const, contractAddress: popCollection },
    coins: { chain: "STARKNET" as const, contractAddress: coin },
  };

  const withoutRowIdentity = <T extends Record<string, unknown>>(rows: T[]) =>
    rows.map(({ id: _id, createdAt: _c, updatedAt: _u, ...row }) => row);

  async function snapshot() {
    return {
      offers: withoutRowIdentity(await prisma.sponsorshipOffer.findMany({ where: scope.offers })),
      bids: withoutRowIdentity(await prisma.sponsorshipBid.findMany({ where: scope.offers, orderBy: { sponsor: "asc" } })),
      proposals: withoutRowIdentity(await prisma.sponsorshipProposal.findMany({ where: scope.proposals })),
      licenses: withoutRowIdentity(await prisma.sponsorshipLicense.findMany({ where: scope.licenses, orderBy: { tokenId: "asc" } })),
      collections: withoutRowIdentity(await prisma.collection.findMany({ where: scope.collections })),
      coins: withoutRowIdentity(await prisma.coin.findMany({ where: scope.coins })),
    };
  }

  async function wipe(): Promise<void> {
    await prisma.sponsorshipBid.deleteMany({ where: scope.offers });
    await prisma.sponsorshipOffer.deleteMany({ where: scope.offers });
    await prisma.sponsorshipProposal.deleteMany({ where: scope.proposals });
    await prisma.sponsorshipLicense.deleteMany({ where: scope.licenses });
    await prisma.collection.deleteMany({ where: scope.collections });
    await prisma.coin.deleteMany({ where: scope.coins });
  }

  beforeAll(async () => {
    prisma = (await import("../db/client.js")).default;
    const { EVENT_SOURCES } = await import("./sources.js");
    apply = async (sourceId, events) => {
      const source = EVENT_SOURCES.find((s) => s.id === sourceId)!;
      await source.apply!(events, { affectedContracts: new Set(), createdCollections: new Set() });
    };
    await wipe();
  });

  afterAll(async () => {
    await wipe();
    await prisma.$disconnect();
  });

  test("one range, block by block into empty tables, and read again on top all leave the same rows", async () => {
    await read([[1, 7]]);
    const once = await snapshot();

    expect(once.offers.map((o) => o.open)).toEqual([false]);
    expect(once.bids).toEqual([]);
    expect(once.proposals.map((p) => [p.open, p.accepted])).toEqual([[false, true]]);
    expect(once.licenses.map((l) => [l.offerId, l.proposalId, l.licenseTermsUri])).toEqual([
      [offerId, null, "ipfs://licença — 商標"],
      [null, proposalId, "ipfs://licença — 商標"],
    ]);
    expect(once.collections.map((c) => [c.name, c.owner])).toEqual([["Coleção ao vivo 🎵", author]]);
    expect(once.coins.map((c) => [c.symbol, c.totalSupply])).toEqual([["BASS", (10n ** 24n).toString()]]);

    await wipe();
    await read([1, 2, 3, 4, 5, 6, 7].map((b) => [b, b]));
    expect(await snapshot()).toEqual(once);

    await read([[1, 7]]);
    expect(await snapshot()).toEqual(once);
  });
});
