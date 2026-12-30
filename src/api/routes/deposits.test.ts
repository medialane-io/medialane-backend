import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import { renderError } from "../http/errors.js";
import { createApp } from "../server.js";
import { createDepositRoutes } from "./deposits.js";

function setup(rate: number | null = 5.6691) {
  const deposits: [string, number][] = [];
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acc1", status: "ACTIVE" });
    await next();
  });
  app.route(
    "/",
    createDepositRoutes({
      brlRate: async () => rate,
      requestBrl: async (accountId, centavos) => {
        deposits.push([accountId, centavos]);
        return { reference: "R", totalCentavos: 1, pixCode: "000201" };
      },
    }),
  );
  app.onError(renderError);
  const post = (body: unknown) =>
    app.request("/brl", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, deposits, post };
}

test("the deposit fee is given in centavos", async () => {
  const res = await setup().app.request("/brl");
  expect(await res.json()).toEqual({ data: { feeCentavos: 2835 } });
  expect((await setup(null).app.request("/brl")).status).toBe(503);
});

test("deposits belong to the signed-in account", async () => {
  const { post, deposits } = setup();
  expect((await post({ centavos: 500 })).status).toBe(201);
  expect(deposits).toEqual([["acc1", 500]]);
});

test.each([{ centavos: 99 }, { centavos: 500.5 }, { centavos: "500" }, {}])("refuses %j", async (body) => {
  const { post, deposits } = setup();
  expect((await post(body)).status).toBe(400);
  expect(deposits).toEqual([]);
});

test("the mounted routes need an API key", async () => {
  expect((await createApp().request("/v1/deposits/brl")).status).toBe(401);
});
