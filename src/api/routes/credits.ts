import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../types/hono.js";
import { env } from "../../config/env.js";
import prisma from "../../db/client.js";
import { brlPrice, readBrlRate } from "../../payments/brl.js";
import { placeCreditOrder, type CreditOrder, type CreditOrderDeps, type CreditOrderInput } from "../../payments/creditOrder.js";
import { newOrderReference } from "../../payments/orderReference.js";
import { normalizeTaxId } from "../../payments/taxId.js";
import { getCurrentEmailIdentity } from "../../utils/emailVerification.js";
import { sendEmail } from "../../utils/mailer.js";
import { badRequest, httpError } from "../http/errors.js";
import { validated } from "../http/validate.js";
import { portalSubject } from "../middleware/portalSubject.js";

const credits = z.number().int().positive();
const text = (max: number) => z.string().trim().min(1).max(max);

const orderBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("pix"), credits }),
  z.object({
    method: z.literal("boleto"),
    credits,
    payer: z.object({
      name: text(120),
      taxId: text(20),
      address: text(200),
      postalCode: z.string().transform((value) => value.replace(/\D/g, "")).pipe(z.string().length(8)),
    }),
  }),
]);

export interface CreditsRouteDeps {
  brlRate: () => Promise<number | null>;
  placeOrder: (accountId: string, order: CreditOrderInput) => Promise<CreditOrder>;
}

export function createCreditsRoutes(deps: CreditsRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/brl-price", async (c) => {
    const rate = await deps.brlRate();
    if (rate === null) throw httpError(503, "The price in reais is not available right now.");
    return c.json({ data: brlPrice(rate) });
  });

  app.post("/orders", validated("json", orderBody), async (c) => {
    const order = c.req.valid("json");
    if (order.method === "boleto") {
      const taxId = normalizeTaxId(order.payer.taxId);
      if (!taxId) throw badRequest("Check the CPF or CNPJ.");
      order.payer.taxId = taxId;
    }
    return c.json({ data: await deps.placeOrder(c.get("account").id, order) }, 201);
  });

  return app;
}

const { CREDIT_ORDERS_EMAIL: ordersEmail, PIX_KEY: key, PIX_NAME: name, PIX_CITY: city } = env;

const orderDeps: CreditOrderDeps = {
  config: ordersEmail && key && name && city ? { ordersEmail, pix: { key, name, city } } : null,
  brlRate: readBrlRate,
  accountOf: async (id) => {
    const [account, email] = await Promise.all([
      prisma.account.findUniqueOrThrow({ where: { id }, select: { publicId: true } }),
      getCurrentEmailIdentity(id),
    ]);
    return { publicId: account.publicId, email: email?.email ?? null };
  },
  send: sendEmail,
  newReference: newOrderReference,
};

const creditsRoutes = new Hono<AppEnv>();
creditsRoutes.use("*", portalSubject);
creditsRoutes.route("/", createCreditsRoutes({ brlRate: readBrlRate, placeOrder: (accountId, order) => placeCreditOrder(orderDeps, accountId, order) }));

export default creditsRoutes;
