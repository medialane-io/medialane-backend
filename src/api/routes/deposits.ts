import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../types/hono.js";
import { env } from "../../config/env.js";
import prisma from "../../db/client.js";
import { feeCentavos, readBrlRate } from "../../deposits/brlRate.js";
import { requestBrlDeposit, type BrlDeposit, type BrlDepositDeps, type BrlDepositInput } from "../../deposits/brlDeposit.js";
import { newReference } from "../../deposits/reference.js";
import { normalizeTaxId } from "../../deposits/taxId.js";
import { accountWallet } from "../../utils/account.js";
import { getCurrentEmailIdentity } from "../../utils/emailVerification.js";
import { sendEmail } from "../../utils/mailer.js";
import { badRequest, httpError } from "../http/errors.js";
import { validated } from "../http/validate.js";
import { portalSubject } from "../middleware/portalSubject.js";

const centavos = z.number().int().min(100);
const text = (max: number) => z.string().trim().min(1).max(max);

const brlBody = z.discriminatedUnion("method", [
  z.object({ method: z.literal("pix"), centavos }),
  z.object({
    method: z.literal("boleto"),
    centavos,
    payer: z.object({
      name: text(120),
      taxId: text(20),
      address: text(200),
      postalCode: z.string().transform((value) => value.replace(/\D/g, "")).pipe(z.string().length(8)),
    }),
  }),
]);

export interface DepositRouteDeps {
  brlRate: () => Promise<number | null>;
  requestBrl: (accountId: string, deposit: BrlDepositInput) => Promise<BrlDeposit>;
}

export function createDepositRoutes(deps: DepositRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/brl", async (c) => {
    const rate = await deps.brlRate();
    if (rate === null) throw httpError(503, "The dollar rate is not available right now.");
    return c.json({ data: { feeCentavos: feeCentavos(rate) } });
  });

  app.post("/brl", validated("json", brlBody), async (c) => {
    const deposit = c.req.valid("json");
    if (deposit.method === "boleto") {
      const taxId = normalizeTaxId(deposit.payer.taxId);
      if (!taxId) throw badRequest("Check the CPF or CNPJ.");
      deposit.payer.taxId = taxId;
    }
    return c.json({ data: await deps.requestBrl(c.get("account").id, deposit) }, 201);
  });

  return app;
}

const { CREDIT_ORDERS_EMAIL: teamEmail, PIX_KEY: key, PIX_NAME: name, PIX_CITY: city } = env;

const brlDeps: BrlDepositDeps = {
  config: teamEmail && key && name && city ? { teamEmail, pix: { key, name, city } } : null,
  brlRate: readBrlRate,
  accountOf: async (id) => {
    const [account, email, wallet] = await Promise.all([
      prisma.account.findUniqueOrThrow({ where: { id }, select: { publicId: true } }),
      getCurrentEmailIdentity(id),
      accountWallet(id),
    ]);
    return { publicId: account.publicId, email: email?.email ?? null, wallet };
  },
  send: sendEmail,
  newReference,
};

const depositRoutes = new Hono<AppEnv>();
depositRoutes.use("*", portalSubject);
depositRoutes.route("/", createDepositRoutes({ brlRate: readBrlRate, requestBrl: (accountId, deposit) => requestBrlDeposit(brlDeps, accountId, deposit) }));

export default depositRoutes;
