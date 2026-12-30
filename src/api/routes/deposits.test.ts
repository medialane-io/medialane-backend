import { expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import { renderError } from "../http/errors.js";
import { createApp } from "../server.js";
import { createDepositRoutes } from "./deposits.js";
import type { BrlDepositInput } from "../../deposits/brlDeposit.js";

const payer = { name: "Ana", taxId: "529.982.247-25", address: "Rua A, 1", postalCode: "01310-100" };

function setup(rate: number | null = 5.6691) {
  const deposits: [string, BrlDepositInput][] = [];
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acc1", status: "ACTIVE" });
    await next();
  });
  app.route(
    "/",
    createDepositRoutes({
      brlRate: async () => rate,
      requestBrl: async (accountId, deposit) => {
        deposits.push([accountId, deposit]);
        return { reference: "R", totalCentavos: 1, pixCode: null };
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

test("deposits belong to the signed-in account, with the payer's numbers normalized", async () => {
  const { post, deposits } = setup();
  expect((await post({ method: "pix", centavos: 500 })).status).toBe(201);
  expect((await post({ method: "boleto", centavos: 500, payer })).status).toBe(201);
  expect(deposits).toEqual([
    ["acc1", { method: "pix", centavos: 500 }],
    ["acc1", { method: "boleto", centavos: 500, payer: { ...payer, taxId: "52998224725", postalCode: "01310100" } }],
  ]);
});

test.each([
  { method: "pix", centavos: 99 },
  { method: "pix", centavos: 500.5 },
  { method: "card", centavos: 500 },
  { method: "boleto", centavos: 500 },
  { method: "boleto", centavos: 500, payer: { ...payer, name: " " } },
  { method: "boleto", centavos: 500, payer: { ...payer, postalCode: "123" } },
])("refuses %j", async (body) => {
  const { post, deposits } = setup();
  expect((await post(body)).status).toBe(400);
  expect(deposits).toEqual([]);
});

test("a wrong CPF or CNPJ is named in the answer", async () => {
  const res = await setup().post({ method: "boleto", centavos: 500, payer: { ...payer, taxId: "529.982.247-24" } });
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "Check the CPF or CNPJ." });
});

test("the mounted routes need an API key", async () => {
  expect((await createApp().request("/v1/deposits/brl")).status).toBe(401);
});
