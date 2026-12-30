import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { PrismaClient } from "@prisma/client";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";

const databaseUrl = process.env.SQL_TEST_DATABASE_URL;
const NOW = 1_800_000_000;

describe.skipIf(!databaseUrl)("private subscriptions against Postgres", () => {
  let prisma: PrismaClient;
  let app: Hono<AppEnv>;
  let registered = true;
  const address = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  const plan = { title: "Studio", contentUrl: "https://a.test/secret", price: "20000000", periodDays: 30, receivingAddress: "0xa1" };
  const signed = { subscriber: "0xf", expiresAt: NOW + 60, signature: ["0x1", "0x2"] };

  const call = async (method: string, path: string, as?: string, body?: unknown) => {
    const headers: Record<string, string> = { "content-type": "application/json", ...(as ? { "x-test-account": as } : {}) };
    const res = await app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, data: (JSON.parse(text) as { data?: any }).data };
  };

  beforeAll(async () => {
    prisma = (await import("../../db/client.js")).default;
    const { createPrivateSubscriptionRoutes } = await import("./private-subscriptions.js");
    const { renderError } = await import("../http/errors.js");
    for (const id of ["ps-ana", "ps-bia"]) await prisma.account.create({ data: { id, publicId: id } });
    app = new Hono<AppEnv>();
    app.route("/", createPrivateSubscriptionRoutes({
      signedIn: async (c, next) => (c.req.header("x-test-account") ? next() : c.json({ error: "Sign in" }, 401)),
      accountOf: async (c) => c.req.header("x-test-account")!,
      walletOf: async (id) => (id === "ps-ana" ? address(1) : address(2)),
      canReceive: async () => registered,
      access: {
        passSecret: "s".repeat(32),
        now: () => NOW,
        verifySigner: async () => ({ ok: true }),
        readPayment: async (_to, proof) => (proof.channelKey === "0x5ec" ? { amount: 20_000_000n, paidAt: NOW } : null),
      },
    }));
    app.onError(renderError);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  test("the whole life of a subscription", async () => {
    expect((await call("POST", "/", undefined, plan)).status).toBe(401);
    registered = false;
    expect((await call("POST", "/", "ps-ana", plan)).status).toBe(422);
    registered = true;
    const created = await call("POST", "/", "ps-ana", plan);
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ creator: address(1), receivingAddress: address(0xa1), price: "20000000", active: true });
    const id = created.data.id as string;

    // The same address, written another way, can't serve a second subscription.
    expect((await call("POST", "/", "ps-bia", { ...plan, receivingAddress: "0x00A1" })).status).toBe(409);

    // The public page never shows the receiving address or the content.
    const shown = await call("GET", `/${id}`);
    expect(shown.data).toMatchObject({ id, title: "Studio" });
    expect(shown.text).not.toContain("a1");
    expect(shown.text).not.toContain("secret");

    expect((await call("GET", `/${id}/payment`)).status).toBe(401);
    expect((await call("GET", `/${id}/payment`, "ps-bia")).data).toMatchObject({ receivingAddress: address(0xa1), price: "20000000" });

    const proof = { ...signed, channelKey: "0x5ec", payments: [{ index: 0, transactionHash: "0x3" }] };
    expect((await call("POST", `/${id}/open`, undefined, proof)).data).toEqual({
      title: null, url: plan.contentUrl, endsAt: new Date((NOW + 30 * 86_400) * 1000).toISOString(),
    });
    const refused = await call("POST", `/${id}/open`, undefined, { ...proof, channelKey: "0xbad" });
    expect(refused.status).toBe(403);
    expect(refused.text).not.toContain("secret");

    // Only the creator hands out passes, edits, or sees the details.
    expect((await call("POST", `/${id}/passes`, "ps-bia", { subscriber: "0xf" })).status).toBe(404);
    const { pass } = (await call("POST", `/${id}/passes`, "ps-ana", { subscriber: "0xf", days: 7 })).data;
    expect((await call("POST", `/${id}/open`, undefined, { ...signed, pass })).status).toBe(200);
    expect((await call("POST", `/${id}/open`, undefined, { ...signed, subscriber: "0xe", pass })).status).toBe(403);
    expect((await call("PATCH", `/${id}`, "ps-bia", { title: "Mine" })).status).toBe(404);
    expect((await call("GET", "/mine", "ps-bia")).data).toEqual([]);

    // Price and address stay as they were paid.
    const edited = await call("PATCH", `/${id}`, "ps-ana", { title: "New", active: false, price: "1", receivingAddress: "0xb" });
    expect(edited.data).toMatchObject({ title: "New", active: false, price: "20000000", receivingAddress: address(0xa1) });

    // Closing stops new payments; people who paid keep access.
    expect((await call("GET", `/${id}/payment`, "ps-bia")).status).toBe(409);
    expect((await call("POST", `/${id}/open`, undefined, proof)).status).toBe(200);
    expect((await call("GET", "/nope")).status).toBe(404);
  });
});
