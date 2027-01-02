import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { Hono } from "hono";
import { typedData as starknetTypedData } from "starknet";
import type { PrismaClient } from "@prisma/client";
import { computeOwnerGuid, generateStarkKeyPair, signWithPrivateKey, siwsTypedData } from "@medialane/sdk/starknet";
import type { AppEnv } from "../../types/hono.js";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;

const key = generateStarkKeyPair();
const other = generateStarkKeyPair();
const keyGuid = computeOwnerGuid(key.publicKeyHex);
let ownersOnchain: string[] = [];

/** Identity rows are never deleted, so every test has wallets of its own. */
let WALLET = "";
let OLD = "";
const newWallet = () => "0x" + generateStarkKeyPair().publicKeyHex.slice(2).padStart(64, "0");

describe.skipIf(!databaseUrl)("POST /users/me/wallet/link", () => {
  let prisma: PrismaClient;
  let app: Hono<AppEnv>;
  let issue: (accountId: string) => string;
  const appId = "PASSPORT";

  beforeAll(async () => {
    mock.module("../../auth/ownersOnchain.js", () => ({ ownersOnchain: async () => ownersOnchain }));
    const real = { ...(await import("../../auth/ownerKeyProof.js")) };
    mock.module("../../auth/ownerKeyProof.js", () => ({
      ...real,
      ownerKeyProofDeps: (pubkey: string) => ({ verify: real.verifyOwnerKey(pubkey), isDeployed: async () => true }),
    }));
    prisma = (await import("../../db/client.js")).default;
    const users = (await import("./users.js")).default;
    issue = (await import("../../utils/accountSessionToken.js")).issueAccountSessionToken;
    const { renderError } = await import("../http/errors.js");
    app = new Hono<AppEnv>();
    app.onError(renderError);
    app.use("*", async (c, next) => {
      c.set("appId", appId);
      await next();
    });
    app.route("/users", users);
  });

  afterEach(() => void setSystemTime());

  beforeEach(() => {
    ownersOnchain = [computeOwnerGuid(key.publicKeyHex)];
    WALLET = newWallet();
    OLD = newWallet();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  let count = 0;
  const account = async (wallet?: string, app = appId) =>
    (
      await prisma.account.create({
        data: {
          publicId: `link-${Date.now()}-${count++}`,
          status: "ACTIVE",
          identities: wallet ? { create: [{ scheme: "wallet", provider: "mediawallet", chain: "STARKNET", address: wallet, appId: app }] } : undefined,
        },
        select: { id: true },
      })
    ).id;

  async function link(session: string | null, over: Record<string, unknown> = {}, signer = key) {
    const nonce = `nonce-${Date.now()}-${count++}`;
    await prisma.siwsNonce.create({ data: { walletAddress: WALLET, nonce, expiresAt: new Date(Date.now() + 60_000) } });
    const signature = signWithPrivateKey(signer.privateKeyHex, starknetTypedData.getMessageHash(siwsTypedData(WALLET, nonce), WALLET));
    const body = { walletAddress: WALLET, nonce, signature, ownerPubkey: signer.publicKeyHex, ...over };
    const send = () =>
      app.request("/users/me/wallet/link", {
        method: "POST",
        headers: { "content-type": "application/json", ...(session ? { "x-account-session": session } : {}) },
        body: JSON.stringify(body),
      });
    return { res: await send(), again: send };
  }

  const held = (accountId: string) =>
    prisma.identity.findMany({ where: { accountId, scheme: "wallet" }, select: { address: true, status: true, linkedOwnerGuid: true }, orderBy: { createdAt: "asc" } });

  test("gives the account the wallet, and records that it came from another app", async () => {
    await account(WALLET, "MEDIALANE_IO");
    const id = await account();
    const { res } = await link(issue(id));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ walletAddress: WALLET });
    expect(await held(id)).toEqual([{ address: WALLET, status: "ACTIVE", linkedOwnerGuid: keyGuid }]);
    const { productionRecoveryDeps } = await import("../../recovery/walletRecovery.js");
    expect(await productionRecoveryDeps.walletIsLinked(id, WALLET)).toBe(true);
  });

  test("leaves the account that already had it as it was, recovery included", async () => {
    const first = await account(WALLET, "MEDIALANE_IO");
    await link(issue(await account()));
    expect(await held(first)).toEqual([{ address: WALLET, status: "ACTIVE", linkedOwnerGuid: null }]);
    const { productionRecoveryDeps } = await import("../../recovery/walletRecovery.js");
    expect(await productionRecoveryDeps.walletIsLinked(first, WALLET)).toBe(false);
  });

  test("refuses a key that is not an owner onchain", async () => {
    ownersOnchain = [computeOwnerGuid("0x123")];
    const id = await account();
    const { res } = await link(issue(id));
    expect(res.status).toBe(401);
    expect(await held(id)).toEqual([]);
  });

  test("accepts a signature once", async () => {
    const { res, again } = await link(issue(await account()));
    expect(res.status).toBe(200);
    expect((await again()).status).toBe(400);
  });

  test("keeps the account's own wallet unless it is asked to replace it", async () => {
    const id = await account(OLD);
    const refused = await link(issue(id));
    expect(refused.res.status).toBe(409);
    expect((await refused.res.json()) as object).toMatchObject({ error: "wallet_already_attached" });
    expect(await held(id)).toEqual([{ address: OLD, status: "ACTIVE", linkedOwnerGuid: null }]);

    expect((await link(issue(id), { replace: true })).res.status).toBe(200);
    expect(await held(id)).toEqual([
      { address: OLD, status: "INACTIVE", linkedOwnerGuid: null },
      { address: WALLET, status: "ACTIVE", linkedOwnerGuid: keyGuid },
    ]);
  });

  test("linking the wallet the account already has changes nothing", async () => {
    const id = await account(WALLET);
    expect((await link(issue(id))).res.status).toBe(200);
    expect(await held(id)).toEqual([{ address: WALLET, status: "ACTIVE", linkedOwnerGuid: null }]);
  });

  test("refuses a wallet another account of this app has", async () => {
    await account(WALLET);
    const id = await account();
    const { res } = await link(issue(id));
    expect(res.status).toBe(409);
    expect(await held(id)).toEqual([]);
  });

  const me = async (session: string) =>
    ((await (await app.request("/users/me", { headers: { "x-account-session": session } })).json()) as { walletAddress: string | null }).walletAddress;
  const actsAs = async (session: string) => {
    const { readSession } = await import("../../utils/accountSession.js");
    const { walletFromAccountLink } = await import("../../auth/walletProof.js");
    const read = await readSession(session);
    return read.verdict === "ok" ? ((await walletFromAccountLink(read.accountId))?.address ?? null) : null;
  };
  /** The check remembers a good answer for a minute. */
  const aMinuteLater = () => setSystemTime(new Date(Date.now() + 61_000));

  test("once the key is removed from the wallet, the account can no longer act as it", async () => {
    const session = issue(await account());
    await link(session);
    expect(await actsAs(session)).toBe(WALLET);
    ownersOnchain = [computeOwnerGuid("0x123")];
    aMinuteLater();
    expect(await actsAs(session)).toBeNull();
    const email = await app.request("/users/me/email", {
      method: "POST", headers: { "x-account-session": session, "content-type": "application/json" }, body: JSON.stringify({ email: "a@example.com" }),
    });
    expect(email.status).toBe(409);
  });

  test("the app is still told which wallet it was, so it can ask for it again", async () => {
    const session = issue(await account());
    await link(session);
    ownersOnchain = [];
    aMinuteLater();
    expect(await me(session)).toBe(WALLET);
    const current = await app.request("/users/me/wallet", { method: "POST", headers: { "x-account-session": session } });
    expect(await current.json()).toMatchObject({ walletAddress: WALLET });
  });

  test("removing the key changes nothing for the account the wallet came from", async () => {
    const first = issue(await account(WALLET, "MEDIALANE_IO"));
    await link(issue(await account()));
    ownersOnchain = [];
    expect(await actsAs(first)).toBe(WALLET);
  });

  test("after its key is removed, the account can link the wallet again with another key", async () => {
    const session = issue(await account());
    await link(session);
    ownersOnchain = [];
    aMinuteLater();
    expect(await actsAs(session)).toBeNull();
    ownersOnchain = [computeOwnerGuid(key.publicKeyHex)];
    expect((await link(session)).res.status).toBe(200);
    expect(await actsAs(session)).toBe(WALLET);
  });

  test("linking again with a new key puts the account on that key", async () => {
    const id = await account();
    await link(issue(id));
    ownersOnchain = [computeOwnerGuid(other.publicKeyHex)];
    expect((await link(issue(id), {}, other)).res.status).toBe(200);
    expect(await held(id)).toEqual([{ address: WALLET, status: "ACTIVE", linkedOwnerGuid: computeOwnerGuid(other.publicKeyHex) }]);
  });

  test("after its key is removed, the account can take another wallet without replacing anything", async () => {
    const id = await account();
    await link(issue(id));
    const first = WALLET;
    ownersOnchain = [];
    aMinuteLater();
    WALLET = newWallet();
    ownersOnchain = [computeOwnerGuid(other.publicKeyHex)];
    expect((await link(issue(id), {}, other)).res.status).toBe(200);
    expect(await held(id)).toEqual([
      { address: first, status: "INACTIVE", linkedOwnerGuid: keyGuid },
      { address: WALLET, status: "ACTIVE", linkedOwnerGuid: computeOwnerGuid(other.publicKeyHex) },
    ]);
  });

  test("needs the account session", async () => {
    expect((await link(null)).res.status).toBe(401);
  });
});
