import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import { renderError } from "../http/errors.js";
import { createApp } from "../server.js";
import { createCreditsRoutes } from "./credits.js";
import type { CreditOrderInput } from "../../payments/creditOrder.js";

const payer = { name: "Ana", taxId: "529.982.247-25", address: "Rua A, 1", postalCode: "01310-100" };

function setup(rate: number | null = 5.6691) {
  const orders: [string, CreditOrderInput][] = [];
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acc1", status: "ACTIVE" });
    await next();
  });
  app.route(
    "/",
    createCreditsRoutes({
      brlRate: async () => rate,
      placeOrder: async (accountId, order) => {
        orders.push([accountId, order]);
        return { reference: "R", credits: order.credits, centavos: 1, pixCode: null };
      },
    }),
  );
  app.onError(renderError);
  const post = (body: unknown) =>
    app.request("/orders", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { app, orders, post };
}

test("the price is given per credit with the order fee", async () => {
  const res = await setup().app.request("/brl-price");
  expect(await res.json()).toEqual({ data: { centavosPerCredit: 5.6691, feeCentavos: 2835 } });
  expect((await setup(null).app.request("/brl-price")).status).toBe(503);
});

test("orders belong to the signed-in account, with the payer's numbers normalized", async () => {
  const { post, orders } = setup();
  expect((await post({ method: "pix", credits: 500 })).status).toBe(201);
  expect((await post({ method: "boleto", credits: 500, payer })).status).toBe(201);
  expect(orders).toEqual([
    ["acc1", { method: "pix", credits: 500 }],
    ["acc1", { method: "boleto", credits: 500, payer: { ...payer, taxId: "52998224725", postalCode: "01310100" } }],
  ]);
});

test.each([
  { method: "pix", credits: 0 },
  { method: "pix", credits: 500.5 },
  { method: "card", credits: 500 },
  { method: "boleto", credits: 500 },
  { method: "boleto", credits: 500, payer: { ...payer, name: " " } },
  { method: "boleto", credits: 500, payer: { ...payer, postalCode: "123" } },
])("refuses %j", async (body) => {
  const { post, orders } = setup();
  expect((await post(body)).status).toBe(400);
  expect(orders).toEqual([]);
});

test("a wrong CPF or CNPJ is named in the answer", async () => {
  const res = await setup().post({ method: "boleto", credits: 500, payer: { ...payer, taxId: "529.982.247-24" } });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "Check the CPF or CNPJ." });
});

test("the mounted routes need an API key", async () => {
  expect((await createApp().request("/v1/credits/brl-price")).status).toBe(401);
});
