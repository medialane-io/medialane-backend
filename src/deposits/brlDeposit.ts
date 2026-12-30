import type { EmailMessage } from "../utils/mailer.js";
import { Refusal } from "../utils/refusal.js";
import { feeCentavos } from "./brlRate.js";
import { pixCode, type PixReceiver } from "./pixCode.js";

export interface BrlDeposit {
  reference: string;
  totalCentavos: number;
  pixCode: string;
}

export interface BrlDepositDeps {
  config: { teamEmail: string; pix: PixReceiver } | null;
  brlRate(): Promise<number | null>;
  accountOf(accountId: string): Promise<{ publicId: string; email: string | null; wallet: string | null }>;
  send(message: EmailMessage): Promise<boolean>;
  newReference(): string;
}

export async function requestBrlDeposit(deps: BrlDepositDeps, accountId: string, centavos: number): Promise<BrlDeposit> {
  if (!deps.config) throw new Refusal(503, "Pix is not available right now.");
  const { teamEmail, pix } = deps.config;

  const [rate, account] = await Promise.all([deps.brlRate(), deps.accountOf(accountId)]);
  if (rate === null) throw new Refusal(503, "The dollar rate is not available right now.");
  if (!account.wallet) throw new Refusal(422, "A wallet is needed to receive the funds.");

  const reference = deps.newReference();
  const totalCentavos = centavos + feeCentavos(rate);
  const sent = await deps.send({
    to: teamEmail,
    replyTo: account.email ?? undefined,
    template: "brl-deposit",
    data: {
      reference,
      totalCentavos,
      centavos,
      brlRate: rate,
      wallet: account.wallet,
      publicId: account.publicId,
      accountEmail: account.email,
    },
  });
  if (!sent) throw new Refusal(503, "The deposit request could not be sent. Try again in a moment.");

  return { reference, totalCentavos, pixCode: pixCode(pix, { centavos: totalCentavos, reference }) };
}
