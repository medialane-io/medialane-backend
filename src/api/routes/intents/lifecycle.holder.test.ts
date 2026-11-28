import { beforeEach, expect, mock, test } from "bun:test";
import { siwsTypedData } from "@medialane/sdk/starknet";

const WALLET = "0x06958ce9523a63b831c5d3a691059affe47dfaab5124a9d7bf10f80a080b8cf0";
const row = {
  id: "mine",
  accountId: "key-account",
  status: "PENDING",
  type: "TRANSFER_TOKEN",
  chain: "STARKNET",
  requester: WALLET,
  typedData: siwsTypedData(WALLET, "n1"),
  calls: [],
  signature: null,
  expiresAt: new Date(Date.now() + 60_000),
  txHash: null,
};
let currentWallets: Record<string, string> = {};

mock.module("../../../db/client.js", () => ({
  default: {
    account: { findUnique: async () => ({ status: "ACTIVE", sessionsValidFrom: null }) },
    identity: {
      findFirst: async ({ where }: { where: { accountId: string } }) =>
        currentWallets[where.accountId] ? { address: currentWallets[where.accountId] } : null,
    },
    transactionIntent: {
      findFirst: async () => ({ ...row }),
      update: async () => row,
      updateMany: async () => ({ count: 0 }),
    },
  },
}));

const checked: string[][] = [];
const realVerify = { ...(await import("../../../auth/verify.js")) };
mock.module("../../../auth/verify.js", () => ({
  ...realVerify,
  verifyWalletSignature: async ({ signature }: { signature: string[] }) => {
    checked.push(signature);
    if (!signature.includes("guardian")) throw new Error("wallet/missing-guardian-sig");
    return { ok: true };
  },
}));

let chainReadable = true;
const realStarknet = { ...(await import("../../../utils/starknet.js")) };
mock.module("../../../utils/starknet.js", () => ({
  ...realStarknet,
  callRpc: async () => {
    throw chainReadable ? Object.assign(new Error("Contract error"), { code: 40 }) : new Error("rpc down");
  },
}));

const { Hono } = await import("hono");
const { registerLifecycleRoutes } = await import("./lifecycle.js");
const { issueAccountSessionToken } = await import("../../../utils/accountSessionToken.js");
const { renderError } = await import("../../http/errors.js");

const signed: string[] = [];
const app = new Hono<import("../../../types/hono.js").AppEnv>();
app.use("*", async (c, next) => {
  c.set("account", { id: "key-account", status: "ACTIVE" } as never);
  await next();
});
registerLifecycleRoutes(app, (async (holder: { address: string }, _typedData: unknown, signature: string[]) => {
  signed.push(holder.address ?? String(holder));
  return [...signature, "guardian"];
}) as never);
app.onError(renderError);

const sign = (session?: string) =>
  app.request("/mine/signature", {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...(session ? { "x-account-session": issueAccountSessionToken(session) } : {}) },
    body: JSON.stringify({ signature: ["0x1", "0x2"] }),
  });

beforeEach(() => {
  chainReadable = true;
  currentWallets = {};
  signed.length = 0;
  checked.length = 0;
});

test("the guardian does not sign for a wallet neither the signed-in account nor the key's account holds", async () => {
  currentWallets = { "signed-in": "0x999" };
  const res = await sign("signed-in");
  expect(res.status).toBe(403);
  expect(signed).toEqual([]);
  expect(checked).toEqual([["0x1", "0x2"]]);
});

test("an unreadable chain still reads as a network problem", async () => {
  chainReadable = false;
  const res = await sign("signed-in");
  expect(res.status).toBe(503);
  expect(signed).toEqual([]);
});

test("the guardian signs for the signed-in account's wallet", async () => {
  currentWallets = { "signed-in": WALLET };
  const res = await sign("signed-in");
  expect(res.status).toBe(200);
  expect(signed).toEqual([WALLET]);
});

test("the guardian signs for the wallet of the API key's own account", async () => {
  currentWallets = { "key-account": WALLET };
  const res = await sign();
  expect(res.status).toBe(200);
  expect(signed).toEqual([WALLET]);
});
