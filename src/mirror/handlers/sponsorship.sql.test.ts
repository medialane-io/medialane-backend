import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";
import { num } from "starknet";
import {
  LICENSE_MINTED_SELECTOR,
  PROPOSAL_ACCEPTED_SELECTOR,
  SPONSORSHIP_ACCEPTED_SELECTOR,
  STARKNET_IP_SPONSORSHIP_CONTRACT,
} from "../../config/constants.js";
import { normalizeAddress } from "../../utils/starknet.js";
import type { RawStarknetEvent } from "../../types/starknet.js";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("sponsorship events against Postgres", () => {
  let prisma: PrismaClient;
  const contractAddress = normalizeAddress("STARKNET", STARKNET_IP_SPONSORSHIP_CONTRACT);
  const base = BigInt(Date.now()) * 1000n;
  const offerLicense = (base + 1n).toString();
  const proposalLicense = (base + 2n).toString();
  const where = { chain: "STARKNET" as const, contractAddress, tokenId: { in: [offerLicense, proposalLicense] } };

  const hex = (n: bigint | number) => num.toHex(n);
  const event = (selector: string, keys: string[], data: string[] = []): RawStarknetEvent =>
    ({ from_address: contractAddress, keys: [hex(BigInt(selector)), ...keys], data, block_number: 1, transaction_hash: "0x5" }) as unknown as RawStarknetEvent;

  const accepted = (selector: string, id: bigint, licenseId: string) =>
    event(selector, [hex(id), "0x0", hex(BigInt(licenseId)), "0x0", "0xabc"], ["0xa11", "0x64", "0x0", "0x0"]);
  const minted = (licenseId: string) =>
    event(LICENSE_MINTED_SELECTOR, [hex(BigInt(licenseId)), "0x0", "0xb0b", "0xa11"], ["0xc0", "0x7", "0x0", "0x0", "0x1", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0"]);

  beforeAll(async () => {
    prisma = (await import("../../db/client.js")).default;
  });

  afterAll(async () => {
    await prisma.sponsorshipLicense.deleteMany({ where });
    await prisma.$disconnect();
  });

  test("a license minted in the same range as its acceptance keeps its offer or proposal", async () => {
    const { applySponsorship } = await import("./sponsorship.js");
    await applySponsorship(
      [
        accepted(SPONSORSHIP_ACCEPTED_SELECTOR, 41n, offerLicense),
        minted(offerLicense),
        accepted(PROPOSAL_ACCEPTED_SELECTOR, 42n, proposalLicense),
        minted(proposalLicense),
      ],
      { affectedContracts: new Set(), createdCollections: new Set() },
    );
    const licenses = await prisma.sponsorshipLicense.findMany({ where, orderBy: { tokenId: "asc" } });
    expect(licenses.map((l) => [l.offerId, l.proposalId])).toEqual([["41", null], [null, "42"]]);
  });

  test("reading the same range again changes nothing", async () => {
    const { applySponsorship } = await import("./sponsorship.js");
    await applySponsorship([minted(offerLicense)], { affectedContracts: new Set(), createdCollections: new Set() });
    const license = await prisma.sponsorshipLicense.findFirst({ where: { ...where, tokenId: offerLicense } });
    expect(license?.offerId).toBe("41");
    expect(await prisma.sponsorshipLicense.count({ where })).toBe(2);
  });
});
