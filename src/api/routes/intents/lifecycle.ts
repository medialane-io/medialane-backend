import { typedData as starknetTypedData, type Call, type TypedData } from "starknet";
import type { Hono } from "hono";
import { type Prisma as PrismaTypes, type TransactionIntent } from "@prisma/client";
import prisma from "../../../db/client.js";
import { populateSignedCalls, type BuildableIntentKind } from "@medialane/sdk/starknet";
import { verifyWalletSignature, type VerifyResult } from "../../../auth/verify.js";
import { GuardianUnavailableError, productionCosign, type Cosign } from "../../../utils/guardianCosign.js";
import type { AppEnv } from "../../../types/hono.js";
import { currentHolderAmong } from "../../../auth/heldWallet.js";
import { currentSession } from "../../../utils/accountSession.js";
import { callRpc } from "../../../utils/starknet.js";
import { walletAccepts } from "../../../utils/selfPayTransaction.js";
import { starknet } from "@medialane/sdk/contract";
import { log } from "./_shared.js";
import { MARKETPLACE_INTENT_TYPES, RECEIPT_HYDRATED_INTENT_TYPES, verifyAndSettle } from "../../../orchestrator/intent/settle.js";

const { confirmSchema, signatureSchema } = starknet;
import { notFound } from "../../http/errors.js";
import { validated } from "../../http/validate.js";

const SIGNED_KINDS: Partial<Record<string, BuildableIntentKind>> = {
  CREATE_LISTING: "listing",
  MAKE_OFFER: "offer",
  COUNTER_OFFER: "counter-offer",
  CANCEL_ORDER: "cancel",
};

async function ownIntent(c: { get(key: "account"): { id: string } }, id: string): Promise<TransactionIntent> {
  const intent = await prisma.transactionIntent.findFirst({ where: { id, accountId: c.get("account").id } });
  if (!intent) throw notFound("Intent");
  return intent;
}

function toApiIntent(intent: TransactionIntent) {
  const { accountId: _accountId, ...rest } = intent;
  return rest;
}

export const NOT_THE_REQUESTERS_SIGNATURE = "That signature is not from the wallet this intent was built for";

export function signatureIsRefused(proof: VerifyResult): boolean {
  return !proof.ok && proof.reason === "invalid";
}

async function walletRejects(wallet: string, typedData: unknown, signature: string[]): Promise<boolean> {
  try {
    const hash = starknetTypedData.getMessageHash(typedData as TypedData, wallet);
    const answer = await walletAccepts((request) => callRpc((provider) => provider.callContract(request)), wallet, hash, signature);
    return !answer.ok && answer.reason === "invalid";
  } catch {
    return false;
  }
}

export function registerLifecycleRoutes(
  intents: Hono<AppEnv>,
  cosign: Cosign = productionCosign,
  holderOf: typeof currentHolderAmong = currentHolderAmong,
): void {

  intents.get("/:id", async (c) => {
    const { id } = c.req.param();
    const intent = await ownIntent(c, id);

    if (intent.expiresAt < new Date() && intent.status === "PENDING") {
      const { count } = await prisma.transactionIntent.updateMany({
        where: { id, status: "PENDING" },
        data: { status: "EXPIRED" },
      });
      if (count > 0) intent.status = "EXPIRED";
    }

    return c.json({ data: toApiIntent(intent) });
  });

  intents.patch("/:id/signature", validated("json", signatureSchema), async (c) => {
    const { id } = c.req.param();
    const parsedBody = c.req.valid("json");

    const intent = await ownIntent(c, id);

    if (intent.type === "MINT" || intent.type === "CREATE_COLLECTION" || intent.type === "FULFILL_ORDER") {
      return c.json({ error: "Intent type does not require a signature" }, 400);
    }
    if (intent.status !== "PENDING") {
      return c.json({ error: `Intent is ${intent.status}` }, 409);
    }

    const session = c.req.header("x-account-session");
    const signedIn = session ? (await currentSession(session))?.accountId : undefined;
    const holder = await holderOf(intent.requester, [signedIn, c.get("account").id]);

    let signature: string[];
    try {
      signature = holder ? await cosign(holder, intent.typedData, parsedBody.signature) : parsedBody.signature;
    } catch (err) {
      if (!(err instanceof GuardianUnavailableError)) throw err;
      return c.json({ error: "The Starknet network could not be read, so this was not sent and nothing was charged." }, 503);
    }

    let proof: VerifyResult;
    try {
      proof = await verifyWalletSignature({
        chain: intent.chain,
        address: intent.requester,
        typedData: intent.typedData,
        signature,
      });
    } catch (err) {
      if (await walletRejects(intent.requester, intent.typedData, signature)) {
        log.warn({ err, id, requester: intent.requester }, "Intent signature refused: the wallet rejects it");
        return c.json({ error: NOT_THE_REQUESTERS_SIGNATURE }, 403);
      }
      log.warn({ err, id, requester: intent.requester }, "Intent signature refused: the chain could not be read");
      return c.json({ error: "The Starknet network could not be read, so this was not sent and nothing was charged." }, 503);
    }

    if (signatureIsRefused(proof)) {
      log.warn({ id, requester: intent.requester }, "Intent signature refused: it is not the requester's");
      return c.json({ error: NOT_THE_REQUESTERS_SIGNATURE }, 403);
    }
    if (!proof.ok) {
      log.warn({ id, requester: intent.requester }, "Intent signature accepted unproven: the wallet is not on chain yet");
    }

    const kind = SIGNED_KINDS[intent.type];
    const calls = intent.calls as unknown as Call[];
    const populatedCalls = kind ? populateSignedCalls(kind, { calls, typedData: intent.typedData as unknown as TypedData }, signature) : calls;

    const updated = await prisma.transactionIntent.update({
      where: { id },
      data: { signature, status: "SIGNED", calls: populatedCalls as PrismaTypes.InputJsonValue },
    });

    log.info({ id, type: intent.type }, "Intent signed — calls populated, ready for client submission");
    return c.json({ data: toApiIntent(updated) });
  });

  intents.patch("/:id/confirm", validated("json", confirmSchema), async (c) => {
    const { id } = c.req.param();
    const parsed = c.req.valid("json");

    const { txHash } = parsed;
    const intent = await ownIntent(c, id);

    if (!MARKETPLACE_INTENT_TYPES.has(intent.type) && !RECEIPT_HYDRATED_INTENT_TYPES.has(intent.type)) {
      return c.json({ error: "Intent type does not require tx confirmation" }, 400);
    }

    if (intent.status === "SUBMITTED" || intent.status === "CONFIRMED" || intent.status === "FAILED") {
      return c.json({ data: toApiIntent(intent) });
    }

    if (intent.status !== "SIGNED") {
      return c.json({ error: `Intent is ${intent.status}` }, 409);
    }

    const updated = await prisma.transactionIntent.update({
      where: { id },
      data: { status: "SUBMITTED", txHash },
    });

    verifyAndSettle(id, txHash).catch((err) => {
      log.error({ err, id, txHash }, "verifyAndSettle threw unexpectedly");
    });

    log.info({ id, txHash }, "Intent submitted for background verification");
    return c.json({ data: toApiIntent(updated) }, 202);
  });
}
