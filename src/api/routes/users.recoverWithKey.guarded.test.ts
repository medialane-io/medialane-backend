import { beforeEach, expect, mock, test } from "bun:test";
import { Hono } from "hono";
import { ec, typedData as starknetTypedData, type TypedData } from "starknet";
import { siwsTypedData, signWithPrivateKey } from "@medialane/sdk/starknet";
import type { AppEnv } from "../../types/hono.js";

const OWNER_KEY = "0x012b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b";
const OTHER_KEY = "0x023c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c";
const GUARDIAN_KEY = "0x034d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d";
const WALLET = "0x06958ce9523a63b831c5d3a691059affe47dfaab5124a9d7bf10f80a080b8cf0";

const nonces = new Map<string, { nonce: string; walletAddress: string; expiresAt: Date }>();
let links: { accountId: string; address: string; status: "ACTIVE" | "INACTIVE" }[] = [];

mock.module("../../db/client.js", () => ({
  default: {
    account: { findUnique: async () => ({ status: "ACTIVE", sessionsValidFrom: null }) },
    identity: {
      findFirst: async ({ where }: { where: { accountId: string; address?: unknown; status?: string } }) =>
        links.find(
          (l) =>
            l.accountId === where.accountId &&
            (typeof where.address !== "string" || l.address === where.address) &&
            (!where.status || l.status === where.status),
        ) ?? null,
    },
    siwsNonce: {
      findUnique: async ({ where }: { where: { nonce: string } }) => nonces.get(where.nonce) ?? null,
      delete: async ({ where }: { where: { nonce: string } }) => void nonces.delete(where.nonce),
      deleteMany: async ({ where }: { where: { nonce: string } }) => ({ count: nonces.delete(where.nonce) ? 1 : 0 }),
    },
  },
}));

const signedBy = (key: string, hash: string, r: string, s: string) =>
  ec.starkCurve.verify(new ec.starkCurve.Signature(BigInt(r), BigInt(s)), hash, ec.starkCurve.getPublicKey(key));

const realVerify = { ...(await import("../../auth/verify.js")) };
mock.module("../../auth/verify.js", () => ({
  ...realVerify,
  verifyWalletSignature: async (args: { address: string; typedData: unknown; signature: string[] }) => {
    const hash = starknetTypedData.getMessageHash(args.typedData as TypedData, args.address);
    const [r, s, guardianR, guardianS] = args.signature;
    if (!signedBy(OWNER_KEY, hash, r!, s!)) throw new Error("wallet/invalid-owner-sig");
    if (guardianR === undefined) throw new Error("wallet/missing-guardian-sig");
    return signedBy(GUARDIAN_KEY, hash, guardianR, guardianS!) ? { ok: true } : { ok: false, reason: "invalid" };
  },
}));

let guardianReadable = true;
const guardianSigned: unknown[] = [];
const realCosign = { ...(await import("../../utils/guardianCosign.js")) };
mock.module("../../utils/guardianCosign.js", () => ({
  ...realCosign,
  productionCosign: async (holder: { address: string }, data: unknown, ownerSignature: string[]) => {
    if (!guardianReadable) throw new realCosign.GuardianUnavailableError();
    guardianSigned.push(holder.address);
    const hash = starknetTypedData.getMessageHash(data as TypedData, holder.address);
    return [...ownerSignature, ...signWithPrivateKey(GUARDIAN_KEY, hash)];
  },
}));

let walletOnChain = true;
const realStarknet = { ...(await import("../../utils/starknet.js")) };
mock.module("../../utils/starknet.js", () => ({ ...realStarknet, isDeployed: async () => walletOnChain }));

const replaced: unknown[] = [];
const realAccount = { ...(await import("../../utils/account.js")) };
mock.module("../../utils/account.js", () => ({
  ...realAccount,
  replaceWallet: async (params: unknown) => void replaced.push(params),
}));

const { consumeSiwsProof } = await import("../../auth/walletProof.js");
const { issueAccountSessionToken } = await import("../../utils/accountSessionToken.js");
const users = (await import("./users.js")).default;

const app = new Hono<AppEnv>();
app.use("*", async (c, next) => {
  c.set("appId", "MEDIALANE_IO");
  await next();
});
app.route("/users", users);

const signature = (key: string) =>
  signWithPrivateKey(key, starknetTypedData.getMessageHash(siwsTypedData(WALLET, "n1"), WALLET));

const recover = (accountId: string, key: string) =>
  app.request("/users/me/wallet/recover-with-key", {
    method: "POST",
    headers: { "content-type": "application/json", "x-account-session": issueAccountSessionToken(accountId) },
    body: JSON.stringify({ walletAddress: WALLET, nonce: "n1", signature: signature(key) }),
  });

const expectNothingChanged = () => {
  expect(replaced).toEqual([]);
  expect(nonces.has("n1")).toBe(true);
};

beforeEach(() => {
  links = [{ accountId: "had-it", address: WALLET, status: "INACTIVE" }];
  guardianReadable = true;
  walletOnChain = true;
  guardianSigned.length = 0;
  replaced.length = 0;
  nonces.clear();
  nonces.set("n1", { nonce: "n1", walletAddress: WALLET, expiresAt: new Date(Date.now() + 60_000) });
});

test("an account switches back with the key to a protected wallet it had before", async () => {
  const res = await recover("had-it", OWNER_KEY);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ walletAddress: WALLET });
  expect(replaced).toHaveLength(1);
});

test("the key alone does not move a protected wallet into an account that never had it", async () => {
  const res = await recover("never-had-it", OWNER_KEY);
  expect(res.status).toBe(401);
  expect(guardianSigned).toEqual([]);
  expectNothingChanged();
});

test("another key recovers nothing", async () => {
  const res = await recover("had-it", OTHER_KEY);
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "invalid_signature" });
  expectNothingChanged();
});

test("an unreadable guardian reads as a network problem", async () => {
  guardianReadable = false;
  const res = await recover("had-it", OWNER_KEY);
  expect(res.status).toBe(503);
  expect(await res.json()).toMatchObject({ error: "network_unavailable" });
  expectNothingChanged();
});

test("a wallet that is not on chain reads as not deployed", async () => {
  walletOnChain = false;
  guardianReadable = false;
  const res = await recover("had-it", OWNER_KEY);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ error: "account_not_deployed" });
  expectNothingChanged();
});

test("other wallet proofs get no guardian signature", async () => {
  const result = await consumeSiwsProof({ chain: "STARKNET", wallet: WALLET, nonce: "n1", signature: signature(OWNER_KEY) });
  expect(result).toMatchObject({ ok: false, status: 401 });
  expect(guardianSigned).toEqual([]);
});
