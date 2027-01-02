import { Hono, type Context } from "hono";
import { computeOwnerGuid } from "@medialane/sdk/starknet";
import { z } from "zod";
import { validated } from "../http/validate.js";
import prisma from "../../db/client.js";
import { identityAuth, identityAuthWalletOptional } from "../middleware/identityAuth.js";
import { SIGN_IN_REQUIRED } from "../middleware/sessionRefusal.js";
import { accountWallet, attachLinkedWallet, ensureAccountForWallet, liveEmailWhere, replaceEmail, replaceWallet, WalletAlreadyAttachedError, WalletReplacementLimitError } from "../../utils/account.js";
import { normalizeAddress } from "../../utils/starknet.js";
import type { AppEnv } from "../../types/hono.js";
import { Chain } from "@prisma/client";
import { callerApp } from "../../utils/caller.js";
import { ACTIVE_IDENTITY, IDENTITY_SCHEME, emailValues, normalizeIdentityValue } from "../../utils/identity.js";
import { currentSession } from "../../utils/accountSession.js";
import { issueAccountSessionToken } from "../../utils/accountSessionToken.js";
import { consumeSiwsProof, recoveryProofDeps, walletFromSignInToken } from "../../auth/walletProof.js";
import { walletInHistory } from "../../auth/heldWallet.js";
import { ownerKeyProofDeps } from "../../auth/ownerKeyProof.js";
import { getCurrentEmailIdentity, canClaimEmail, shouldAddEmailIdentity } from "../../utils/emailVerification.js";
import { issueVerificationCode } from "./auth-email.js";
import { createLogger } from "../../utils/logger.js";
import { emailDeadlineFor } from "../../utils/emailDeadline.js";
import { needsKeySetup, setupWalletKey, productionWalletKeyDeps } from "../../provisioning/walletKey.js";
import { completeRecovery, productionRecoveryDeps, recoveryStatus, startRecovery, type RecoveryOutcome } from "../../recovery/walletRecovery.js";
import { DEFAULT_CHAIN } from "../../config/chains.js";
import { sendEmail } from "../../utils/mailer.js";
import { sendSupportRequest } from "../../support/supportRequest.js";

const log = createLogger("routes:users");

const users = new Hono<AppEnv>();

const walletTypeSchema = z.string().max(64);
const chainEnum = z.nativeEnum(Chain);

const VALID_CHAINS = new Set<Chain>(Object.values(Chain));

const meBodySchema = z.object({
  walletType: walletTypeSchema.optional(),

  chain: chainEnum.optional(),

  email: z.email().optional(),

});

const generateWalletBodySchema = z.object({

  newWalletSiwsToken: z.string(),
});

users.post("/me", identityAuth, validated("json", meBodySchema), async (c) => {
  const walletAddress = c.get("walletAddress") as string;
  const parsed = c.req.valid("json");
  const provider = (parsed.walletType ?? "UNKNOWN").toLowerCase();
  const appId = callerApp(c);
  const chain: Chain = parsed.chain ?? DEFAULT_CHAIN;

  if (chain !== "STARKNET") {
    return c.json({
      error: "Only STARKNET is supported on /v1/users/me in v1 — cross-chain registration arrives with SIWE/SIWB",
    }, 400);
  }

  const session = c.req.header("x-account-session");
  const linkToAccountId = session ? (await currentSession(session))?.accountId : undefined;

  let accountId: string;
  try {
    ({ accountId } = await ensureAccountForWallet({
      wallet: c.get("provenWallet"),
      provider,
      appId,
      linkToAccountId,
    }));
  } catch (err) {
    if (err instanceof WalletAlreadyAttachedError) {
      return c.json({ error: "wallet_already_attached", message: "This account already has a wallet." }, 409);
    }
    throw err;
  }

  if (parsed.email) {
    const existing = await prisma.identity.findFirst({
      where: liveEmailWhere(appId, emailValues(parsed.email)),
      select: { id: true },
    });
    if (shouldAddEmailIdentity({ emailHeldByAnyAccount: existing !== null, accountHasEmail: (await getCurrentEmailIdentity(accountId)) !== null })) {
      await prisma.identity.create({
        data: {
          accountId,
          scheme: IDENTITY_SCHEME.EMAIL,
          value: normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, parsed.email),
          appId,
        },
      });
      issueVerificationCode(parsed.email, appId).catch((err: unknown) => {
        log.error({ err }, "Failed to auto-send verification code");
      });
    }

  }

  return c.json({ walletAddress });
});

users.post("/me/generate-wallet", identityAuth, validated("json", generateWalletBodySchema), async (c) => {
  const walletAddress = c.get("walletAddress") as string;
  const parsed = c.req.valid("json");

  const newWallet = walletFromSignInToken(parsed.newWalletSiwsToken);
  if (!newWallet) {
    return c.json({ error: "Invalid or expired token for the new wallet" }, 400);
  }

  const existing = await prisma.identity.findUnique({
    where: { appId_chain_address: { appId: callerApp(c), chain: "STARKNET", address: walletAddress }, ...ACTIVE_IDENTITY },
    select: { accountId: true },
  });
  if (!existing) return c.json({ error: "Account not found" }, 404);

  const appId = callerApp(c);

  try {
    await replaceWallet({
      accountId: existing.accountId,
      appId,
      wallet: newWallet,
    });
  } catch (err) {
    if (err instanceof WalletReplacementLimitError) {
      return c.json({ error: "Please try again tomorrow", code: "wallet_replacement_limit" }, 429);
    }
    throw err;
  }

  return c.json({ walletAddress: newWallet.address });
});

const recoverWithKeyBodySchema = z.object({
  walletAddress: z.string().min(1),
  nonce: z.string().min(1),
  signature: z.array(z.string()).min(1),
});

users.post("/me/wallet/recover-with-key", validated("json", recoverWithKeyBodySchema), async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);

  const body = c.req.valid("json");
  const walletAddress = normalizeAddress("STARKNET", body.walletAddress);
  const holder = await walletInHistory(accountId, walletAddress);
  const proof = await consumeSiwsProof(
    { chain: "STARKNET", wallet: walletAddress, nonce: body.nonce, signature: body.signature },
    holder ? recoveryProofDeps(holder) : undefined,
  );
  if (!proof.ok) return c.json(proof.body, proof.status);

  await replaceWallet({ accountId, appId: callerApp(c), wallet: proof.wallet, limited: false });
  return c.json({ walletAddress });
});

const linkWalletSchema = recoverWithKeyBodySchema.extend({
  ownerPubkey: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/),
  replace: z.boolean().optional(),
});

users.post("/me/wallet/link", validated("json", linkWalletSchema), async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);

  const body = c.req.valid("json");
  const walletAddress = normalizeAddress("STARKNET", body.walletAddress);
  const proof = await consumeSiwsProof(
    { chain: "STARKNET", wallet: walletAddress, nonce: body.nonce, signature: body.signature },
    ownerKeyProofDeps(body.ownerPubkey),
  );
  if (!proof.ok) return c.json(proof.body, proof.status);

  try {
    await attachLinkedWallet({ accountId, appId: callerApp(c), wallet: proof.wallet, ownerGuid: computeOwnerGuid(body.ownerPubkey), replace: body.replace });
  } catch (err) {
    if (err instanceof WalletAlreadyAttachedError) {
      return c.json({ error: "wallet_already_attached", message: "This account already has a wallet." }, 409);
    }
    if (err instanceof WalletReplacementLimitError) {
      return c.json({ error: "Please try again tomorrow", code: "wallet_replacement_limit" }, 429);
    }
    throw err;
  }
  return c.json({ walletAddress });
});

users.post("/me/wallet", async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);

  const walletAddress = await accountWallet(accountId);
  if (!walletAddress) return c.json({ walletAddress: null });
  const keySetup = await needsKeySetup(productionWalletKeyDeps, accountId, walletAddress).catch((err) => {
    log.warn({ err, accountId }, "could not read the wallet's owners; login goes on without the key setup");
    return false;
  });
  return c.json({ walletAddress, needsKeySetup: keySetup });
});

const walletKeySchema = z.object({
  newOwnerPubkey: z.string().regex(/^0x[0-9a-fA-F]{1,64}$/),
});

users.post("/me/wallet/key", validated("json", walletKeySchema), async (c) => {
  const { newOwnerPubkey } = c.req.valid("json");
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  const outcome = await setupWalletKey(productionWalletKeyDeps, accountId, newOwnerPubkey);
  if (outcome.status !== 200) return c.json({ error: outcome.error }, outcome.status);
  return c.json({ walletAddress: outcome.walletAddress, removeOwnerGuid: outcome.removeOwnerGuid });
});

const recoveryResponse = (c: Context, outcome: RecoveryOutcome) =>
  outcome.status === 200 ? c.json(outcome.body) : c.json({ error: outcome.error }, outcome.status);

async function sessionAccountId(c: Context<AppEnv>): Promise<string | null> {
  const session = c.req.header("x-account-session");
  return session ? ((await currentSession(session))?.accountId ?? null) : null;
}

users.post("/me/sign-out-other-devices", async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  const nowSeconds = Math.floor(Date.now() / 1000);
  await prisma.account.update({ where: { id: accountId }, data: { sessionsValidFrom: new Date(nowSeconds * 1000) } });
  return c.json({ accountToken: issueAccountSessionToken(accountId) });
});

users.get("/me/wallet/recovery", async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  return recoveryResponse(c, await recoveryStatus(productionRecoveryDeps, accountId));
});

users.post("/me/wallet/recovery", validated("json", walletKeySchema), async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  return recoveryResponse(c, await startRecovery(productionRecoveryDeps, accountId, c.req.valid("json").newOwnerPubkey));
});

users.post("/me/wallet/recovery/complete", validated("json", walletKeySchema), async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  return recoveryResponse(c, await completeRecovery(productionRecoveryDeps, accountId, c.req.valid("json").newOwnerPubkey));
});

const supportBodySchema = z.object({ message: z.string().max(2000).optional() });

users.post("/me/support", validated("json", supportBodySchema), async (c) => {
  const accountId = await sessionAccountId(c);
  if (!accountId) return c.json(SIGN_IN_REQUIRED, 401);
  const sent = await sendSupportRequest(
    {
      emailOf: async (id) => (await getCurrentEmailIdentity(id))?.email ?? null,
      walletsOf: async (id) =>
        (
          await prisma.identity.findMany({
            where: { accountId: id, scheme: IDENTITY_SCHEME.WALLET, address: { not: null } },
            orderBy: { createdAt: "asc" },
            select: { address: true, status: true },
          })
        ).map((w) => ({ address: w.address!, active: w.status === "ACTIVE" })),
      send: sendEmail,
    },
    accountId,
    c.req.valid("json").message,
  );
  if (!sent) return c.json({ error: "The message could not be sent" }, 502);
  return c.json({ ok: true });
});

users.get("/me", identityAuthWalletOptional, async (c) => {
  const sessionAccount = c.get("sessionAccountId");
  const walletAddress = c.get("walletAddress") ?? (sessionAccount ? await accountWallet(sessionAccount) : null);
  const accountId =
    sessionAccount ??
    (walletAddress
      ? (
          await prisma.identity.findUnique({
            where: { appId_chain_address: { appId: callerApp(c), chain: "STARKNET", address: walletAddress }, ...ACTIVE_IDENTITY },
            select: { accountId: true },
          })
        )?.accountId
      : undefined);
  if (!accountId) return c.json({ error: "User not found" }, 404);
  const account = await prisma.account.findUniqueOrThrow({
    where: { id: accountId },
    select: { publicId: true, status: true, createdAt: true },
  });
  const emailIdentity = await getCurrentEmailIdentity(accountId);
  const emailDeadline = emailDeadlineFor({
    status: account.status,
    createdAt: account.createdAt,
    hasEmail: emailIdentity !== null,
  });
  return c.json({
    walletAddress,
    accountId,
    publicId: account.publicId,
    email: emailIdentity?.email ?? null,
    emailDeadline: emailDeadline?.toISOString() ?? null,
  });
});

const changeEmailSchema = z.object({ email: z.email() });

users.post("/me/email", identityAuth, validated("json", changeEmailSchema), async (c) => {
  const walletAddress = c.get("walletAddress") as string;
  const parsed = c.req.valid("json");
  const email = parsed.email;
  const appId = callerApp(c);

  const identity = await prisma.identity.findUnique({
    where: { appId_chain_address: { appId: callerApp(c), chain: "STARKNET", address: walletAddress }, ...ACTIVE_IDENTITY },
    select: { accountId: true },
  });
  if (!identity) return c.json({ error: "User not found" }, 404);
  const accountId = identity.accountId;

  const existingOwner = await prisma.identity.findFirst({
    where: liveEmailWhere(appId, emailValues(email)),
    select: { accountId: true },
  });
  const decision = canClaimEmail(accountId, existingOwner);
  if (!decision.allowed) {
    const message = decision.reason === "already-yours"
      ? "That's already your current email."
      : "That email is already in use on another account.";
    return c.json({ error: message }, 409);
  }

  await replaceEmail({ accountId, appId, email });

  await issueVerificationCode(email, appId);

  return c.json({ email });
});

users.get(
  "/count",
  async (c) => {
    const { chain, appId, walletType, since } = c.req.query();

    const identityWhere: Record<string, unknown> = {};
    if (chain && VALID_CHAINS.has(chain as Chain)) identityWhere.chain = chain;
    if (walletType) identityWhere.provider = walletType.toLowerCase();
    if (appId) identityWhere.appId = appId;

    const accountWhere: Record<string, unknown> = {};
    if (Object.keys(identityWhere).length > 0) accountWhere.identities = { some: identityWhere };
    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) accountWhere.createdAt = { gte: sinceDate };
    }

    const count = await prisma.account.count({ where: accountWhere });
    return c.json({ count, filters: { chain, appId, walletType, since } });
  }
);

export default users;
