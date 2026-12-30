import { expect, test } from "bun:test";
import type { EmailMessage } from "../utils/mailer";
import { requestBrlDeposit, type BrlDepositDeps } from "./brlDeposit";

const boleto = { method: "boleto", centavos: 10_000, payer: { name: "Ana", taxId: "52998224725", address: "Rua A, 1", postalCode: "01310100" } } as const;

function setup(over: Partial<BrlDepositDeps> = {}) {
  const sent: EmailMessage[] = [];
  const deps: BrlDepositDeps = {
    config: { teamEmail: "team@example.com", pix: { key: "pix@example.com", name: "Example", city: "Sao Paulo" } },
    brlRate: async () => 5.6691,
    accountOf: async () => ({ publicId: "pub1", email: "a@b.co", wallet: "0x1" }),
    send: async (message) => (sent.push(message), true),
    newReference: () => "MLAB12CD34",
    ...over,
  };
  return { deps, sent };
}

test("a Pix deposit returns its code and emails the request with the wallet, answerable at the account email", async () => {
  const { deps, sent } = setup();
  const deposit = await requestBrlDeposit(deps, "acc1", { method: "pix", centavos: 10_000 });
  expect(deposit).toMatchObject({ reference: "MLAB12CD34", totalCentavos: 12_835 });
  expect(deposit.pixCode).toContain("5406128.35");
  expect(sent).toEqual([
    {
      to: "team@example.com",
      replyTo: "a@b.co",
      template: "brl-deposit",
      data: { method: "pix", reference: "MLAB12CD34", totalCentavos: 12_835, centavos: 10_000, brlRate: 5.6691, wallet: "0x1", publicId: "pub1", accountEmail: "a@b.co", payer: null },
    },
  ]);
});

test("a boleto deposit emails the payer's details and has no Pix code", async () => {
  const { deps, sent } = setup();
  expect((await requestBrlDeposit(deps, "acc1", boleto)).pixCode).toBeNull();
  expect(sent[0]).toMatchObject({ data: { method: "boleto", payer: boleto.payer } });
});

test("a boleto needs an account email, a Pix deposit does not", async () => {
  const { deps, sent } = setup({ accountOf: async () => ({ publicId: "pub1", email: null, wallet: "0x1" }) });
  await expect(requestBrlDeposit(deps, "acc1", boleto)).rejects.toMatchObject({ status: 409 });
  expect(sent).toEqual([]);
  expect((await requestBrlDeposit(deps, "acc1", { method: "pix", centavos: 10_000 })).pixCode).not.toBeNull();
});

test("a deposit needs a wallet to receive the funds", async () => {
  const { deps, sent } = setup({ accountOf: async () => ({ publicId: "pub1", email: "a@b.co", wallet: null }) });
  await expect(requestBrlDeposit(deps, "acc1", { method: "pix", centavos: 10_000 })).rejects.toMatchObject({ status: 422 });
  expect(sent).toEqual([]);
});

test.each([
  ["the email is not delivered", { send: async () => false }],
  ["there is no exchange rate", { brlRate: async () => null }],
  ["payments are not configured", { config: null }],
])("no payment details are given when %s", async (_, over) => {
  await expect(requestBrlDeposit(setup(over).deps, "acc1", { method: "pix", centavos: 10_000 })).rejects.toMatchObject({ status: 503 });
});
