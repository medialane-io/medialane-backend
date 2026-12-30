import { expect, test } from "bun:test";
import type { EmailMessage } from "../utils/mailer";
import { placeCreditOrder, type CreditOrderDeps } from "./creditOrder";

const boleto = { method: "boleto", credits: 5000, payer: { name: "Ana", taxId: "52998224725", address: "Rua A, 1", postalCode: "01310100" } } as const;

function setup(over: Partial<CreditOrderDeps> = {}) {
  const sent: EmailMessage[] = [];
  const deps: CreditOrderDeps = {
    config: { ordersEmail: "orders@example.com", pix: { key: "pix@example.com", name: "Example", city: "Sao Paulo" } },
    brlRate: async () => 5.6691,
    accountOf: async () => ({ publicId: "pub1", email: "a@b.co" }),
    send: async (message) => (sent.push(message), true),
    newReference: () => "MLAB12CD34",
    ...over,
  };
  return { deps, sent };
}

test("a Pix order returns its code and emails the order, answerable at the account email", async () => {
  const { deps, sent } = setup();
  const order = await placeCreditOrder(deps, "acc1", { method: "pix", credits: 5000 });
  expect(order).toMatchObject({ reference: "MLAB12CD34", credits: 5000, centavos: 31181 });
  expect(order.pixCode).toContain("5406311.81");
  expect(sent).toEqual([
    {
      to: "orders@example.com",
      replyTo: "a@b.co",
      template: "credit-order",
      data: { method: "pix", reference: "MLAB12CD34", credits: 5000, centavos: 31181, publicId: "pub1", accountEmail: "a@b.co", payer: null },
    },
  ]);
});

test("a boleto order emails the payer's details and has no Pix code", async () => {
  const { deps, sent } = setup();
  expect((await placeCreditOrder(deps, "acc1", boleto)).pixCode).toBeNull();
  expect(sent[0]).toMatchObject({ data: { method: "boleto", payer: boleto.payer } });
});

test("a boleto needs an account email, a Pix order does not", async () => {
  const { deps, sent } = setup({ accountOf: async () => ({ publicId: "pub1", email: null }) });
  await expect(placeCreditOrder(deps, "acc1", boleto)).rejects.toMatchObject({ status: 409 });
  expect(sent).toEqual([]);
  expect((await placeCreditOrder(deps, "acc1", { method: "pix", credits: 5000 })).pixCode).not.toBeNull();
});

test.each([
  ["the email is not delivered", { send: async () => false }],
  ["there is no exchange rate", { brlRate: async () => null }],
  ["payments are not configured", { config: null }],
])("no payment details are given when %s", async (_, over) => {
  await expect(placeCreditOrder(setup(over).deps, "acc1", { method: "pix", credits: 5000 })).rejects.toMatchObject({ status: 503 });
});
