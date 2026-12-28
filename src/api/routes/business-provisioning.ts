import { Hono } from "hono";
import { provisioningRegisterSchema } from "@medialane/sdk/contract";
import { bill } from "../../payments/usage.js";
import { productionProvisioningDeps, registerProvisioning, type BusinessProvisioningDeps } from "../../provisioning/register.js";
import type { AppEnv } from "../../types/hono.js";
import { validated } from "../http/validate.js";

export function createBusinessProvisioningRoutes(deps: BusinessProvisioningDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/", validated("json", provisioningRegisterSchema), async (c) => {
    const input = c.req.valid("json");
    const result = await registerProvisioning(deps, input);
    if (result.status === 502) {
      if (result.sent) bill(c, 0, 1);
      return c.json({ error: "deploy_failed", message: result.message }, 502);
    }
    const data = { chain: input.chain, ready: true as const };
    if (result.reused) {
      bill(c, 0, 1);
      return c.json({ data, reusedExistingWallet: true }, 200);
    }
    return c.json({ data }, 201);
  });

  return app;
}

export const businessProvisioningRoutes = createBusinessProvisioningRoutes(productionProvisioningDeps);
