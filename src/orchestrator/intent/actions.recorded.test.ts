import { describe, expect, mock, test } from "bun:test";
import type { Call } from "starknet";
import { starknet } from "@medialane/sdk/contract";
import { sameCalls, type DropOnchain } from "@medialane/sdk/starknet";
import fixtures from "./actions.fixtures.json";

mock.module("../../utils/recipientWallets.js", () => ({
  resolveRecipientWallets: async (_chain: string, emails: string[]) =>
    emails.map((email) => ({ email, walletAddress: fixtures.cases.popIssue.params.recipient })),
}));

const { buildDropManageIntent, buildPopManageIntent } = await import("./drops.js");
const { feeConfigFor } = await import("./fee.js");
const { sdkIntent } = await import("./sdkIntent.js");

const schemas = {
  "drop-claim": starknet.dropClaimSchema,
  "drop-manage": starknet.dropManageSchema,
  "pop-claim": starknet.popClaimSchema,
  "pop-burn": starknet.popBurnSchema,
  "pop-manage": starknet.popManageSchema,
  "create-coin": starknet.createCoinSchema,
  "launch-coin": starknet.launchCoinSchema,
  comment: starknet.commentSchema,
};

interface Fixture {
  kind: keyof typeof schemas;
  params: Record<string, unknown>;
  calls: Call[];
  drop?: { price: string; maxSupply: string };
  noFee?: boolean;
}

async function build(c: Fixture) {
  const body = schemas[c.kind].parse(c.params) as never;
  if (c.kind === "pop-manage") return buildPopManageIntent(body);
  if (c.kind === "drop-manage") {
    const organizer = c.params.owner as string;
    return buildDropManageIntent(body, async () => ({ organizer, maxSupply: 500n, totalMinted: 0n }) as DropOnchain);
  }
  const drop = { ...c.drop, price: BigInt(c.drop?.price ?? 0) } as unknown as DropOnchain;
  return sdkIntent(c.kind)(body, { appId: c.noFee ? "PARTNER" : "MEDIALANE_IO" }, { dropOf: async () => drop }, feeConfigFor(fixtures.fund));
}

describe("drop, POP, coin and comment transactions match the recorded ones", () => {
  for (const [name, c] of Object.entries(fixtures.cases as unknown as Record<string, Fixture>)) {
    test(name, async () => {
      expect(sameCalls((await build(c)).calls, c.calls)).toBe(true);
    });
  }

  test("a certificate for an email is the certificate for that person's wallet", async () => {
    const c = fixtures.cases.popIssue as unknown as Fixture;
    const byEmail = await build({ ...c, params: { ...c.params, recipient: "ana@example.com" } });
    expect(sameCalls(byEmail.calls, c.calls)).toBe(true);
  });
});
