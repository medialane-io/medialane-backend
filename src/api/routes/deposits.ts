import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../types/hono.js";
import { env } from "../../config/env.js";
import prisma from "../../db/client.js";
import { feeCentavos, readBrlRate } from "../../deposits/brlRate.js";
import { requestBrlDeposit, type BrlDeposit, type BrlDepositDeps } from "../../deposits/brlDeposit.js";
import { newReference } from "../../deposits/reference.js";
import { accountWallet } from "../../utils/account.js";
import { getCurrentEmailIdentity } from "../../utils/emailVerification.js";
import { sendEmail } from "../../utils/mailer.js";
import { httpError } from "../http/errors.js";
import { validated } from "../http/validate.js";
import { portalSubject } from "../middleware/portalSubject.js";

const brlBody = z.object({ centavos: z.number().int().min(100) });

export interface DepositRouteDeps {
  brlRate: () => Promise<number | null>;
  requestBrl: (accountId: string, centavos: number) => Promise<BrlDeposit>;
}

export function createDepositRoutes(deps: DepositRouteDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/brl", async (c) => {
    const rate = await deps.brlRate();
    if (rate === null) throw httpError(503, "The dollar rate is not available right now.");
    return c.json({ data: { feeCentavos: feeCentavos(rate) } });
  });

  app.post("/brl", validated("json", brlBody), async (c) => {
    const { centavos } = c.req.valid("json");
    return c.json({ data: await deps.requestBrl(c.get("account").id, centavos) }, 201);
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
depositRoutes.route("/", createDepositRoutes({ brlRate: readBrlRate, requestBrl: (accountId, centavos) => requestBrlDeposit(brlDeps, accountId, centavos) }));

export default depositRoutes;
