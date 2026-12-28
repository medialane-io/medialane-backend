import { describe, expect, test } from "bun:test";
import { resolveFeeConfig } from "@medialane/sdk";
import { appFeeConfig, dropFeeBps, feeConfigFor, platformFeeCalls } from "./fee.js";
import { sponsorshipIntent } from "./sponsorship.js";

const TOKEN = "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8";
const FUND = "0x0123";
const cfg = resolveFeeConfig({ enabled: true, fundAddress: FUND, marketplaceBps: 100, launchpadBps: 100, sponsorshipBps: 100 });

describe("platformFeeCalls", () => {
  test("adds one transfer of 1% to the fund for a Medialane app", () => {
    expect(platformFeeCalls("MEDIALANE_IO", "marketplace", TOKEN, 1_000_000n, cfg)).toEqual([
      { contractAddress: TOKEN, entrypoint: "transfer", calldata: [FUND, "10000", "0"] },
    ]);
  });

  test("adds nothing for a partner app or the default app", () => {
    expect(platformFeeCalls("PARTNER_APP", "marketplace", TOKEN, 1_000_000n, cfg)).toEqual([]);
    expect(platformFeeCalls("MEDIALANE_API", "marketplace", TOKEN, 1_000_000n, cfg)).toEqual([]);
  });

  test("adds nothing while no treasury is configured", () => {
    expect(platformFeeCalls("MEDIALANE_STARKNET", "launchpad", TOKEN, 1_000_000n, feeConfigFor(undefined))).toEqual([]);
  });

  test("adds nothing when the fee rounds to zero", () => {
    expect(platformFeeCalls("MEDIALANE_PORTAL", "sponsorship", TOKEN, 99n, cfg)).toEqual([]);
  });
});

describe("sponsorship accept intents carry the fee", () => {
  const read = {
    sponsorshipBidPayment: async () => ({ paymentToken: TOKEN, amount: "5000000" }),
    sponsorshipProposalPayment: async () => ({ paymentToken: TOKEN, amount: "2000000" }),
  };

  test("accept bid appends a fee on the bid amount for a Medialane app", async () => {
    const built = await sponsorshipIntent("sponsorship-bid-accept")({ author: "0x1", offerId: "7", sponsor: "0x2" }, { appId: "MEDIALANE_IO" }, read, cfg);
    expect(built.calls).toHaveLength(2);
    expect(built.calls[1]).toEqual({ contractAddress: TOKEN, entrypoint: "transfer", calldata: [FUND, "50000", "0"] });
  });

  test("accept proposal appends a fee on the proposal amount", async () => {
    const built = await sponsorshipIntent("sponsorship-proposal-accept")({ owner: "0x1", proposalId: "3" }, { appId: "MEDIALANE_STARKNET" }, read, cfg);
    expect(built.calls[1]).toEqual({ contractAddress: TOKEN, entrypoint: "transfer", calldata: [FUND, "20000", "0"] });
  });

  test("a partner app gets only the protocol call", async () => {
    const built = await sponsorshipIntent("sponsorship-bid-accept")({ author: "0x1", offerId: "7", sponsor: "0x2" }, { appId: "PARTNER" }, read, cfg);
    expect(built.calls).toHaveLength(1);
  });
});

describe("the platform fee configuration", () => {
  test("fees are on and go to the treasury when one is configured", () => {
    expect(feeConfigFor(FUND)).toMatchObject({ enabled: true, fundAddress: FUND });
  });

  test("fees are off when no treasury is configured", () => {
    expect(feeConfigFor(undefined).enabled).toBe(false);
  });

  test("a Medialane app builds with the fee on", () => {
    expect(appFeeConfig("MEDIALANE_IO", cfg).enabled).toBe(true);
  });

  test("a partner app or the default app builds with the fee off", () => {
    expect(appFeeConfig("PARTNER_APP", cfg).enabled).toBe(false);
    expect(appFeeConfig("MEDIALANE_API", cfg).enabled).toBe(false);
  });
});

describe("no fee means no chain reads", () => {
  const explode = {
    sponsorshipBidPayment: async () => { throw new Error("read bid"); },
    sponsorshipProposalPayment: async () => { throw new Error("read proposal"); },
  };

  test("a partner app's accept intents never read the contract", async () => {
    const bid = await sponsorshipIntent("sponsorship-bid-accept")({ author: "0x1", offerId: "7", sponsor: "0x2" }, { appId: "PARTNER" }, explode, cfg);
    const proposal = await sponsorshipIntent("sponsorship-proposal-accept")({ owner: "0x1", proposalId: "3" }, { appId: "PARTNER" }, explode, cfg);
    expect([bid.calls.length, proposal.calls.length]).toEqual([1, 1]);
  });

  test("with no fund address configured, Medialane apps don't read the contract either", async () => {
    const off = feeConfigFor(undefined);
    const bid = await sponsorshipIntent("sponsorship-bid-accept")({ author: "0x1", offerId: "7", sponsor: "0x2" }, { appId: "MEDIALANE_IO" }, explode, off);
    expect(bid.calls).toHaveLength(1);
  });
});

import { platformFeeConfig } from "./fee.js";
import { x402Config } from "../../config/x402.js";

test("the platform fee is always on: 1% to the treasury", () => {
  expect(platformFeeConfig).toMatchObject({ enabled: true, fundAddress: x402Config.treasury, marketplaceBps: 100, launchpadBps: 100, sponsorshipBps: 100 });
});

describe("dropFeeBps", () => {
  test("the launchpad fee applies to Medialane apps when a fund address is set", () => {
    const cfg = feeConfigFor("0x1");
    expect(dropFeeBps("MEDIALANE_IO", cfg)).toBe(100);
    expect(dropFeeBps("MEDIALANE_STARKNET", cfg)).toBe(100);
  });

  test("no launchpad fee for other apps, or with no fund address", () => {
    expect(dropFeeBps("MEDIALANE_API", feeConfigFor("0x1"))).toBe(0);
    expect(dropFeeBps("MEDIALANE_IO", feeConfigFor(undefined))).toBe(0);
  });
});
