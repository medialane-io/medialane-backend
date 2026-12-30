import { expect, test } from "bun:test";
import type { PrivatePayment } from "@medialane/sdk/starknet";
import { subscriberAccess, type AccessDeps, type OpenRequest } from "./access.js";
import { issuePass, passEndsAt } from "./pass.js";

const DAY = 86_400;
const NOW = 1_800_000_000;
const SECRET = "s".repeat(32);
const SUBSCRIBER = `0x${"1".padStart(64, "0")}`;
const terms = { id: "s1", price: 20n, periodDays: 30, receivingAddress: "0xa" };
const signed = { subscriber: "0x1", expiresAt: NOW + 60, signature: ["0x1", "0x2"] };
const paid: OpenRequest = { ...signed, channelKey: "0x5ec", payments: [{ index: 0, transactionHash: "0x3" }] };

function deps(over: Partial<AccessDeps> = {}, payment: PrivatePayment | null = { amount: 20n, paidAt: NOW - DAY }): AccessDeps {
  return { passSecret: SECRET, verifySigner: async () => ({ ok: true }), readPayment: async () => payment, now: () => NOW, ...over };
}

test("a payment opens the subscription for one period", async () => {
  expect(await subscriberAccess(deps(), terms, paid)).toBe(NOW + 29 * DAY);
});

test("the payment is read from the signer's wallet to this subscription's address", async () => {
  const reads: unknown[] = [];
  await subscriberAccess(deps({ readPayment: async (...args) => (reads.push(args), { amount: 20n, paidAt: NOW }) }), terms, paid);
  expect(reads).toEqual([["0xa", { channelKey: "0x5ec", sender: SUBSCRIBER, index: 0, transactionHash: "0x3" }]]);
});

test("no payment, too little and an ended period are refused", async () => {
  await expect(subscriberAccess(deps({}, null), terms, paid)).rejects.toMatchObject({ status: 403 });
  await expect(subscriberAccess(deps({}, { amount: 19n, paidAt: NOW }), terms, paid)).rejects.toMatchObject({ status: 403 });
  await expect(subscriberAccess(deps({}, { amount: 20n, paidAt: NOW - 30 * DAY }), terms, paid)).rejects.toThrow("has ended");
});

test("a bad, expired or far-dated signature is refused before the payment is read", async () => {
  const unread = { readPayment: async () => { throw new Error("read"); } };
  await expect(subscriberAccess(deps({ ...unread, verifySigner: async () => ({ ok: false, reason: "invalid" }) }), terms, paid)).rejects.toMatchObject({ status: 403 });
  for (const expiresAt of [NOW - 1, NOW + 301]) {
    await expect(subscriberAccess(deps(unread), terms, { ...paid, expiresAt })).rejects.toThrow("expired");
  }
});

test("when the chain can't be read the answer is try again, never unpaid", async () => {
  const down = async () => { throw new Error("node down"); };
  await expect(subscriberAccess(deps({ readPayment: down }), terms, paid)).rejects.toMatchObject({ status: 503 });
  await expect(subscriberAccess(deps({ verifySigner: down }), terms, paid)).rejects.toMatchObject({ status: 503 });
});

test("a pass opens only its own subscription, for its own wallet, until its end", async () => {
  const pass = (over = {}) => issuePass(SECRET, { subscriptionId: "s1", subscriber: SUBSCRIBER, endsAt: NOW + DAY, ...over });
  const open = (value: string) => subscriberAccess(deps(), terms, { ...signed, pass: value });
  expect(await open(pass())).toBe(NOW + DAY);
  for (const bad of [pass({ subscriptionId: "s2" }), pass({ subscriber: "0x2" }), pass({ endsAt: NOW - 1 }), "x", ""]) {
    await expect(open(bad)).rejects.toMatchObject({ status: 403 });
  }
});

test("a pass can't be extended by editing its date, or made with another secret", () => {
  const holder = { subscriptionId: "s1", subscriber: SUBSCRIBER };
  const pass = issuePass(SECRET, { ...holder, endsAt: NOW });
  expect(passEndsAt(SECRET, pass, holder)).toBe(NOW);
  expect(passEndsAt(SECRET, pass.replace(String(NOW), String(NOW + DAY)), holder)).toBeNull();
  expect(passEndsAt("t".repeat(32), pass, holder)).toBeNull();
});
