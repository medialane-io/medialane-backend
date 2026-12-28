import { describe, expect, test } from "bun:test";
import type { Call } from "starknet";
import { starknet } from "@medialane/sdk/contract";
import { sameCalls } from "@medialane/sdk/starknet";
import { feeConfigFor } from "./fee.js";
import { sponsorshipIntent, type SponsorshipKind } from "./sponsorship.js";
import fixtures from "./sponsorship.fixtures.json";

const schemas = {
  "sponsorship-offer": starknet.sponsorshipOfferSchema,
  "sponsorship-offer-open": starknet.sponsorshipOfferOpenSchema,
  "sponsorship-bid": starknet.sponsorshipBidSchema,
  "sponsorship-bid-retract": starknet.sponsorshipBidRetractSchema,
  "sponsorship-bid-accept": starknet.sponsorshipBidAcceptSchema,
  "sponsorship-proposal": starknet.sponsorshipProposalSchema,
  "sponsorship-proposal-withdraw": starknet.sponsorshipProposalWithdrawSchema,
  "sponsorship-proposal-accept": starknet.sponsorshipProposalAcceptSchema,
  "sponsorship-proposal-reject": starknet.sponsorshipProposalRejectSchema,
};

const readers = {
  sponsorshipBidPayment: async () => fixtures.payment,
  sponsorshipProposalPayment: async () => fixtures.payment,
};

interface Fixture {
  kind: SponsorshipKind;
  params: Record<string, unknown>;
  calls: Call[];
  noFee?: boolean;
}

describe("sponsorship transactions match the recorded ones", () => {
  for (const [name, c] of Object.entries(fixtures.cases as unknown as Record<string, Fixture>)) {
    test(name, async () => {
      const body = schemas[c.kind].parse(c.params);
      const { calls } = await sponsorshipIntent(c.kind)(body as never, { appId: c.noFee ? "PARTNER" : "MEDIALANE_IO" }, readers, feeConfigFor(fixtures.fund));
      expect(sameCalls(calls, c.calls)).toBe(true);
    });
  }

  test("every sponsorship kind is covered", () => {
    expect(new Set(Object.values(fixtures.cases).map((c) => c.kind))).toEqual(new Set(Object.keys(schemas)));
  });
});
