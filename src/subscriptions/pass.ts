import { createHmac, timingSafeEqual } from "node:crypto";

const DOMAIN = "subscription-pass-v1";

export interface PassClaims {
  subscriptionId: string;
  subscriber: string;
  /** Unix seconds. */
  endsAt: number;
}

const mac = (secret: string, { subscriptionId, subscriber, endsAt }: PassClaims) =>
  createHmac("sha256", secret).update([DOMAIN, subscriptionId, subscriber, endsAt].join(".")).digest("base64url");

/** A pass names nobody: it works only for the subscription and wallet it was made for, and nothing is stored. */
export const issuePass = (secret: string, claims: PassClaims): string => `${claims.endsAt}.${mac(secret, claims)}`;

/** When the pass ends, or null when it wasn't made for this subscription and wallet. */
export function passEndsAt(secret: string, pass: string, holder: Omit<PassClaims, "endsAt">): number | null {
  const [, end, given] = /^(\d{1,12})\.([\w-]{43})$/.exec(pass) ?? [];
  if (!end || !given) return null;
  const endsAt = Number(end);
  const expected = mac(secret, { ...holder, endsAt });
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected)) ? endsAt : null;
}
