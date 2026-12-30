import { Prisma, type PrivateSubscription } from "@prisma/client";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { getTokenBySymbol } from "@medialane/sdk";
import { createSubscriptionSchema, openSubscriptionSchema, subscriptionPassSchema, updateSubscriptionSchema } from "@medialane/sdk/contract";
import { STRK20_POOL_ADDRESS, canReceivePrivately, verifyPrivatePayment } from "@medialane/sdk/starknet";
import { env } from "../../config/env.js";
import prisma from "../../db/client.js";
import { issuePass } from "../../subscriptions/pass.js";
import { subscriberAccess, type AccessDeps } from "../../subscriptions/access.js";
import type { AppEnv } from "../../types/hono.js";
import { accountWallet, ensureAccountForWallet } from "../../utils/account.js";
import { callerApp } from "../../utils/caller.js";
import { verifySignerCosigned } from "../../utils/guardianCosign.js";
import { callRpc, isDeployed, normalizeAddress } from "../../utils/starknet.js";
import { httpError, notFound } from "../http/errors.js";
import { validated } from "../http/validate.js";
import { identityAuth, type WalletEnv } from "../middleware/identityAuth.js";

const DAY_SECONDS = 86_400;
const USDC = getTokenBySymbol("USDC")!.address;

export interface SubscriptionRouteDeps {
  signedIn: MiddlewareHandler;
  accountOf(c: Context): Promise<string>;
  walletOf(accountId: string): Promise<string | null>;
  canReceive(address: string): Promise<boolean>;
  access: AccessDeps;
}

const publicView = (s: PrivateSubscription, creator: string) => ({
  id: s.id,
  creator,
  title: s.title,
  description: s.description,
  image: s.image,
  contentTitle: s.contentTitle,
  price: s.price.toString(),
  periodDays: s.periodDays,
  active: s.active,
  createdAt: s.createdAt.toISOString(),
});

const ownView = (s: PrivateSubscription, creator: string) => ({
  ...publicView(s, creator),
  receivingAddress: s.receivingAddress,
  contentUrl: s.contentUrl,
});

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

export function createPrivateSubscriptionRoutes(deps: SubscriptionRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  const { signedIn } = deps;
  const missing = () => notFound("Subscription");

  async function live(id: string) {
    const subscription = await prisma.privateSubscription.findUnique({ where: { id } });
    const creator = subscription && (await deps.walletOf(subscription.accountId));
    if (!subscription || !creator) throw missing();
    return { subscription, creator };
  }

  async function owned(c: Context, id: string) {
    const [accountId, found] = await Promise.all([deps.accountOf(c), live(id)]);
    if (found.subscription.accountId !== accountId) throw missing();
    return found;
  }

  app.get("/mine", signedIn, async (c) => {
    const accountId = await deps.accountOf(c);
    const [creator, rows] = await Promise.all([
      deps.walletOf(accountId),
      prisma.privateSubscription.findMany({ where: { accountId }, orderBy: { createdAt: "desc" } }),
    ]);
    return c.json({ data: creator ? rows.map((row) => ownView(row, creator)) : [] });
  });

  app.post("/", signedIn, validated("json", createSubscriptionSchema), async (c) => {
    const { price, receivingAddress: given, ...details } = c.req.valid("json");
    const receivingAddress = normalizeAddress("STARKNET", given);
    const accountId = await deps.accountOf(c);
    const creator = await deps.walletOf(accountId);
    if (!creator) throw httpError(409, "This account has no wallet yet");
    const ready = await deps.canReceive(receivingAddress).catch(() => {
      throw httpError(503, "We couldn't check the receiving address right now. Please try again in a moment.");
    });
    if (!ready) throw httpError(422, "This address can't receive private payments yet. Turn on its private balance first.");
    try {
      const row = await prisma.privateSubscription.create({ data: { ...details, price: BigInt(price), receivingAddress, accountId } });
      return c.json({ data: ownView(row, creator) }, 201);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw httpError(409, "Each subscription needs its own receiving address, and this one is already in use.");
      }
      throw err;
    }
  });

  app.get("/:id", async (c) => {
    const { subscription, creator } = await live(c.req.param("id"));
    return c.json({ data: publicView(subscription, creator) });
  });

  app.patch("/:id", signedIn, validated("json", updateSubscriptionSchema), async (c) => {
    const { subscription, creator } = await owned(c, c.req.param("id"));
    const row = await prisma.privateSubscription.update({ where: { id: subscription.id }, data: c.req.valid("json") });
    return c.json({ data: ownView(row, creator) });
  });

  app.get("/:id/payment", signedIn, async (c) => {
    const { subscription } = await live(c.req.param("id"));
    if (!subscription.active) throw httpError(409, "This subscription is closed to new payments.");
    c.header("Cache-Control", "no-store");
    return c.json({ data: { receivingAddress: subscription.receivingAddress, token: USDC, price: subscription.price.toString() } });
  });

  app.post("/:id/passes", signedIn, validated("json", subscriptionPassSchema), async (c) => {
    const { subscription } = await owned(c, c.req.param("id"));
    const { subscriber, days = subscription.periodDays } = c.req.valid("json");
    const endsAt = (deps.access.now?.() ?? Math.floor(Date.now() / 1000)) + days * DAY_SECONDS;
    const pass = issuePass(deps.access.passSecret, {
      subscriptionId: subscription.id,
      subscriber: normalizeAddress("STARKNET", subscriber),
      endsAt,
    });
    return c.json({ data: { pass, endsAt: iso(endsAt) } }, 201);
  });

  app.post("/:id/open", validated("json", openSubscriptionSchema), async (c) => {
    const subscription = await prisma.privateSubscription.findUnique({ where: { id: c.req.param("id") } });
    if (!subscription) throw missing();
    const endsAt = await subscriberAccess(deps.access, subscription, c.req.valid("json"));
    c.header("Cache-Control", "no-store");
    return c.json({ data: { title: subscription.contentTitle, url: subscription.contentUrl, endsAt: iso(endsAt) } });
  });

  return app;
}

export default createPrivateSubscriptionRoutes({
  signedIn: identityAuth as unknown as MiddlewareHandler,
  accountOf: async (c) => {
    const wallet = (c as unknown as Context<WalletEnv>).get("provenWallet");
    return (await ensureAccountForWallet({ wallet, appId: callerApp(c) })).accountId;
  },
  walletOf: accountWallet,
  canReceive: (address) => callRpc((provider) => canReceivePrivately(provider, STRK20_POOL_ADDRESS, address)),
  access: {
    passSecret: env.HMAC_KEY,
    verifySigner: async (input) => ((await isDeployed(input.address)) ? verifySignerCosigned(input) : { ok: false, reason: "not_deployed" }),
    readPayment: (recipient, proof) =>
      callRpc((provider) => verifyPrivatePayment(provider, { pool: STRK20_POOL_ADDRESS, token: USDC, recipient, proof })),
  },
});
