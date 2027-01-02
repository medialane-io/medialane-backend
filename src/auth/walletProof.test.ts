import { beforeEach, expect, mock, test } from "bun:test";
import { typedData, ec } from "starknet";
import { siwsTypedData, signWithPrivateKey } from "@medialane/sdk/starknet";
import type { VerifyResult } from "./verify.js";

const OWNER_KEY = "0x012b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b";
const OTHER_KEY = "0x023c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c";
const OWNER_PUBKEY = ec.starkCurve.getStarkKey(OWNER_KEY);
const WALLET = "0x06958ce9523a63b831c5d3a691059affe47dfaab5124a9d7bf10f80a080b8cf0";

const nonces = new Map<string, { nonce: string; walletAddress: string; expiresAt: Date }>();

const linkedWallets = new Map<string, string>();
const realProvisioning = { ...(await import("../utils/provisioningKey.js")) };
const PLATFORM_SECRET = "p".repeat(64);

mock.module("../utils/provisioningKey.js", () => ({
  ...realProvisioning,
  provisioningKey: (accountId: string) => realProvisioning.provisioningKeyWith(PLATFORM_SECRET, accountId),
}));

mock.module("../db/client.js", () => ({
  default: {
    identity: {
      findFirst: async ({ where }: { where: { accountId: string } }) =>
        linkedWallets.has(where.accountId) ? { address: linkedWallets.get(where.accountId)!, linkedOwnerGuid: null } : null,
    },
    siwsNonce: {
      findUnique: async ({ where }: { where: { nonce: string } }) => nonces.get(where.nonce) ?? null,
      delete: async ({ where }: { where: { nonce: string } }) => void nonces.delete(where.nonce),
      deleteMany: async ({ where }: { where: { nonce: string } }) => ({ count: nonces.delete(where.nonce) ? 1 : 0 }),
    },
  },
}));

const { consumeSiwsProof, walletFromAccountLink, walletFromPlatformKey } = await import("./walletProof.js");

const signed = (key: string, nonce: string) =>
  signWithPrivateKey(key, typedData.getMessageHash(siwsTypedData(WALLET, nonce), WALLET));

const chainSays = (result: VerifyResult, deployed: boolean) => {
  const asked: string[] = [];
  return {
    asked,
    deps: {
      verify: async () => {
        asked.push("verify");
        return result;
      },
      isDeployed: async () => deployed,
    },
  };
};

const proof = (nonce: string, signature: string[], newWalletOwnerKey?: string) => ({
  chain: "STARKNET" as const,
  wallet: WALLET,
  nonce,
  signature,
  ...(newWalletOwnerKey ? { newWalletOwnerKey } : {}),
});

beforeEach(() => {
  nonces.clear();
  nonces.set("n1", { nonce: "n1", walletAddress: WALLET, expiresAt: new Date(Date.now() + 60_000) });
});

test("a wallet not yet on chain is proven by its owner key, once per nonce", async () => {
  const { deps, asked } = chainSays({ ok: false, reason: "invalid" }, false);
  const first = await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), OWNER_PUBKEY), deps);
  expect(first).toMatchObject({ ok: true, wallet: { chain: "STARKNET", address: WALLET } });
  expect(asked).toEqual([]);

  const again = await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), OWNER_PUBKEY), deps);
  expect(again).toMatchObject({ ok: false, status: 400, body: { error: "nonce_expired" } });
});

test("a signature by another key, or not a signature, proves nothing and keeps the nonce", async () => {
  const { deps } = chainSays({ ok: true }, false);
  for (const signature of [signed(OTHER_KEY, "n1"), signed(OWNER_KEY, "n2"), ["0x1", "0x2"], ["0x1"], ["nope", "0x2"]]) {
    const result = await consumeSiwsProof(proof("n1", signature, OWNER_PUBKEY), deps);
    expect(result).toMatchObject({ ok: false, status: 401, body: { error: "invalid_signature" } });
  }
  expect(nonces.has("n1")).toBe(true);
});

test("a wallet on chain is judged by the chain, not by the key it was created with", async () => {
  const refused = chainSays({ ok: false, reason: "invalid" }, true);
  expect(await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), OWNER_PUBKEY), refused.deps))
    .toMatchObject({ ok: false, status: 401 });
  expect(refused.asked).toEqual(["verify"]);

  const accepted = chainSays({ ok: true }, true);
  expect(await consumeSiwsProof(proof("n1", signed(OTHER_KEY, "n1"), OWNER_PUBKEY), accepted.deps))
    .toMatchObject({ ok: true });
});

const down = async (): Promise<never> => {
  throw new Error("rpc down");
};

test("when the chain can't be read, nothing is proven and the answer says so", async () => {
  for (const ownerKey of [OWNER_PUBKEY, undefined]) {
    const result = await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), ownerKey), { verify: down, isDeployed: down });
    expect(result).toMatchObject({ ok: false, status: 503, body: { error: "network_unavailable" } });
  }
  expect(nonces.has("n1")).toBe(true);
});

test("a wallet that rejects a signature by failing is an invalid signature when the chain can be read", async () => {
  for (const ownerKey of [OWNER_PUBKEY, undefined]) {
    const result = await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), ownerKey), { verify: down, isDeployed: async () => true });
    expect(result).toMatchObject({ ok: false, status: 401, body: { error: "invalid_signature" } });
  }
  expect(nonces.has("n1")).toBe(true);
});

test("an account's linked wallet is read from the account, and only from there", async () => {
  linkedWallets.set("acc_1", WALLET);
  expect(await walletFromAccountLink("acc_1")).toMatchObject({ chain: "STARKNET", address: WALLET });
  expect(await walletFromAccountLink("acc_2")).toBeNull();
});

test("a platform wallet is derived from the account it belongs to", () => {
  const expected = realProvisioning.provisioningKeyWith(PLATFORM_SECRET, "acc_1").walletAddress;
  expect(BigInt(walletFromPlatformKey("STARKNET", "acc_1").address)).toBe(BigInt(expected));
});

test("without an owner key a wallet is only proven on chain", async () => {
  const { deps } = chainSays({ ok: false, reason: "not_deployed" }, false);
  expect(await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1")), deps))
    .toMatchObject({ ok: false, status: 400, body: { error: "account_not_deployed" } });
});

test("a nonce issued for another wallet is refused", async () => {
  nonces.set("n1", { nonce: "n1", walletAddress: "0x123", expiresAt: new Date(Date.now() + 60_000) });
  const { deps } = chainSays({ ok: true }, false);
  expect(await consumeSiwsProof(proof("n1", signed(OWNER_KEY, "n1"), OWNER_PUBKEY), deps))
    .toMatchObject({ ok: false, body: { error: "wallet_mismatch" } });
});

test("an expired nonce is refused and removed", async () => {
  nonces.set("n1", { nonce: "n1", walletAddress: WALLET, expiresAt: new Date(Date.now() - 1000) });
  const { deps } = chainSays({ ok: true }, true);
  expect(await consumeSiwsProof(proof("n1", ["0x1", "0x2"]), deps)).toMatchObject({ ok: false, body: { error: "nonce_expired" } });
  expect(nonces.size).toBe(0);
});
