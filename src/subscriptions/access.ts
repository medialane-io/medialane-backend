import type { z } from "zod";
import type { openSubscriptionSchema } from "@medialane/sdk/contract";
import { subscriptionAccessTypedData, subscriptionEndsAt, type PrivatePayment, type PrivatePaymentProof } from "@medialane/sdk/starknet";
import type { VerifyResult } from "../auth/verify.js";
import { createLogger } from "../utils/logger.js";
import { Refusal } from "../utils/refusal.js";
import { normalizeAddress } from "../utils/starknet.js";
import { passEndsAt } from "./pass.js";

const log = createLogger("subscriptions:access");

const SIGNATURE_MAX_SECONDS = 5 * 60;

export type OpenRequest = z.infer<typeof openSubscriptionSchema>;

export interface AccessDeps {
  passSecret: string;
  verifySigner(input: { address: string; typedData: unknown; signature: string[] }): Promise<VerifyResult>;
  readPayment(recipient: string, proof: PrivatePaymentProof): Promise<PrivatePayment | null>;
  now?: () => number;
}

export interface SubscriptionTerms {
  id: string;
  price: bigint;
  periodDays: number;
  receivingAddress: string;
}

/** The error itself can name the payer or the payment, so only its kind is logged. */
async function orTryAgain<T>(subscriptionId: string, step: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    log.warn({ subscriptionId, step, kind: err instanceof Error ? err.name : "unknown" }, "Subscription check could not finish");
    throw new Refusal(503, "We couldn't check this right now. Please try again in a moment.");
  }
}

/** When this subscriber's access ends, in Unix seconds. Refuses anyone without it. Nothing about the subscriber is stored. */
export async function subscriberAccess(deps: AccessDeps, terms: SubscriptionTerms, request: OpenRequest): Promise<number> {
  const now = deps.now?.() ?? Math.floor(Date.now() / 1000);
  const { expiresAt, signature } = request;
  if (expiresAt < now || expiresAt > now + SIGNATURE_MAX_SECONDS) throw new Refusal(403, "This request has expired. Please try again.");

  const subscriber = normalizeAddress("STARKNET", request.subscriber);
  const typedData = subscriptionAccessTypedData({ subscriptionId: terms.id, expiresAt });
  const signer = await orTryAgain(terms.id, "signature", () => deps.verifySigner({ address: subscriber, typedData, signature }));
  if (!signer.ok) throw new Refusal(403, "The signature doesn't match this wallet.");

  let endsAt: number | null;
  if ("pass" in request) {
    endsAt = passEndsAt(deps.passSecret, request.pass, { subscriptionId: terms.id, subscriber });
  } else {
    const { channelKey, payments } = request;
    const read = await orTryAgain(terms.id, "payment", () =>
      Promise.all(payments.map((payment) => deps.readPayment(terms.receivingAddress, { channelKey, sender: subscriber, ...payment }))),
    );
    endsAt = subscriptionEndsAt(read.filter((payment) => payment !== null), terms);
  }

  if (endsAt === null) throw new Refusal(403, "We found no payment for this subscription.");
  if (endsAt <= now) throw new Refusal(403, "This subscription has ended. Renew it to continue.");
  return endsAt;
}
