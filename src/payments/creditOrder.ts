import { randomInt } from "crypto";
import type { EmailMessage } from "../utils/mailer.js";
import { Refusal } from "../utils/refusal.js";
import { centavosForCredits } from "./brl.js";
import { pixCode, type PixReceiver } from "./pixCode.js";

export interface BoletoPayer {
  name: string;
  taxId: string;
  address: string;
  postalCode: string;
}

export type CreditOrderInput =
  | { method: "pix"; credits: number }
  | { method: "boleto"; credits: number; payer: BoletoPayer };

export interface CreditOrder {
  reference: string;
  credits: number;
  centavos: number;
  pixCode: string | null;
}

export interface CreditOrderDeps {
  config: { ordersEmail: string; pix: PixReceiver } | null;
  brlRate(): Promise<number | null>;
  accountOf(accountId: string): Promise<{ publicId: string; email: string | null }>;
  send(message: EmailMessage): Promise<boolean>;
  newReference(): string;
}

const REFERENCE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

export const newReference = (): string =>
  `ML${Array.from({ length: 8 }, () => REFERENCE_ALPHABET[randomInt(REFERENCE_ALPHABET.length)]).join("")}`;

export async function placeCreditOrder(deps: CreditOrderDeps, accountId: string, order: CreditOrderInput): Promise<CreditOrder> {
  if (!deps.config) throw new Refusal(503, "Pix and boleto are not available right now.");
  const { ordersEmail, pix } = deps.config;

  const [rate, account] = await Promise.all([deps.brlRate(), deps.accountOf(accountId)]);
  if (rate === null) throw new Refusal(503, "The price in reais is not available right now.");
  if (order.method === "boleto" && !account.email) throw new Refusal(409, "Add an email to the account to receive the boleto.");

  const reference = deps.newReference();
  const { method, credits } = order;
  const centavos = centavosForCredits(credits, rate);
  const sent = await deps.send({
    to: ordersEmail,
    replyTo: account.email ?? undefined,
    template: "credit-order",
    data: {
      method,
      reference,
      credits,
      centavos,
      publicId: account.publicId,
      accountEmail: account.email,
      payer: order.method === "boleto" ? order.payer : null,
    },
  });
  if (!sent) throw new Refusal(503, "The order could not be sent. Try again in a moment.");

  return { reference, credits, centavos, pixCode: method === "pix" ? pixCode(pix, { centavos, reference }) : null };
}
