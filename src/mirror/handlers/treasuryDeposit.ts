import prisma from "../../db/client.js";
import { accountIdsHoldingWallet } from "../../utils/account.js";
import { Prisma } from "@prisma/client";
import { createLogger } from "../../utils/logger.js";
import { callRpc, normalizeAddress, normalizeHash } from "../../utils/starknet.js";
import { tokenByAddress, usdcEquivalentAtomic } from "../../payments/token-value.js";
import { priceAt as defaultPriceAt, readUsdPrices } from "../../utils/usdPrices.js";
import { getBlockTimestamp as defaultBlockTimestamp } from "../../utils/blockTimestamp.js";
import { mdlnMultiplier as defaultMdlnMultiplier } from "../../payments/mdln.js";
import {
  creditAccount as defaultCreditAccount,
  settleUnattributedPayment as defaultSettleUnattributed,
} from "../../payments/credits.js";
import { x402Config } from "../../config/x402.js";
import { FINALIZED_STATUSES } from "../../payments/schemes/starknet.js";
import type { RawStarknetEvent } from "../../types/starknet.js";
import { parseDepositEvents, depositNonce, type DepositEvent } from "../../funding/deposits.js";
import { intentSettler } from "../../funding/settle-deposit.js";
import { prismaFundingStore } from "../../funding/store.js";

export { parseDepositEvents, depositNonce, type DepositEvent };

const log = createLogger("mirror:treasury-deposit");

interface DepositReceipt {
  events?: RawStarknetEvent[];
  execution_status?: string;
  finality_status?: string;
}

export interface CreditedPayment {
  paymentId: string;
  apiCreditsId: string;
}

export interface ExistingPayment {
  paymentId: string;
  apiCreditsId: string | null;
}

const asCredited = (payment: ExistingPayment | null): CreditedPayment | null =>
  payment?.apiCreditsId ? { paymentId: payment.paymentId, apiCreditsId: payment.apiCreditsId } : null;

export interface DepositDeps {
  resolveApiCredits: (payer: string) => Promise<{ id: string; accountId: string } | null>;
  recordUnattributed: (input: {
    payer: string;
    asset: string;
    amountAtomic: bigint;
    txHash: string;
    nonce: string;
  }) => Promise<void>;
  existingPayment: (nonce: string) => Promise<ExistingPayment | null>;
  priceAt: typeof defaultPriceAt;
  blockTimestamp: typeof defaultBlockTimestamp;
  mdlnMultiplier: typeof defaultMdlnMultiplier;
  creditAccount: typeof defaultCreditAccount;
  settleUnattributed: typeof defaultSettleUnattributed;
  settleForIntent: (deposit: DepositEvent, nonce: string) => Promise<CreditedPayment | null>;
}

export async function creditDeposit(deposit: DepositEvent, deps: DepositDeps): Promise<CreditedPayment | null> {
  const nonce = depositNonce(deposit.txHash, deposit.depositIndex);
  const existing = await deps.existingPayment(nonce);
  if (existing?.apiCreditsId) return asCredited(existing);

  const token = tokenByAddress(deposit.token);
  if (!token) return null;

  const viaIntent = await deps.settleForIntent(deposit, nonce);
  if (viaIntent) return viaIntent;

  const apiCredits = await deps.resolveApiCredits(deposit.payer);
  if (!apiCredits) {
    await deps.recordUnattributed({
      payer: deposit.payer,
      asset: deposit.token,
      amountAtomic: deposit.amountAtomic,
      txHash: deposit.txHash,
      nonce,
    });
    log.warn(
      { txHash: deposit.txHash, payer: deposit.payer, symbol: token.symbol },
      "Treasury deposit from a wallet with no API client — recorded, not credited",
    );
    return null;
  }

  const at = await deps.blockTimestamp(deposit.blockNumber);
  const price = await deps.priceAt(token.symbol, at);
  if (price === null) {
    throw new Error(
      `No ${token.symbol} price at block ${deposit.blockNumber} while crediting ${deposit.txHash} — retrying rather than crediting wrongly`,
    );
  }

  const valued = usdcEquivalentAtomic(deposit.amountAtomic, token.decimals, price);
  if (valued === null) {
    throw new Error(`Could not value ${deposit.txHash} — retrying`);
  }

  const multiplier = await deps.mdlnMultiplier(deposit.payer);
  const creditedAmount = Math.floor(
    Number(valued / x402Config.usdcAtomicPerCredit) * multiplier,
  );

  const credit = {
    payer: deposit.payer,
    apiCreditsId: apiCredits.id,
    accountId: apiCredits.accountId,
    amountAtomic: valued,
    creditedAmount,
    mdlnMultiplier: multiplier,
    scheme: "starknet-transfer",
    network: "starknet",
    asset: deposit.token,
    txHash: deposit.txHash,
    proofNonce: nonce,
  };

  if (existing) {
    const settled = await deps.settleUnattributed(credit);
    if (settled) {
      log.info(
        { txHash: deposit.txHash, apiCredits: apiCredits.id, creditedAmount, symbol: token.symbol },
        "Treasury deposit credited once its payer had an account",
      );
    }
    return asCredited(await deps.existingPayment(nonce));
  }

  try {
    await deps.creditAccount(credit);
    log.info(
      { txHash: deposit.txHash, apiCredits: apiCredits.id, creditedAmount, symbol: token.symbol },
      "Treasury deposit credited",
    );
  } catch (err) {
    if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
  }
  return asCredited(await deps.existingPayment(nonce));
}

export function payingAccount(accountIds: string[]): string | null {
  return accountIds.length === 1 ? accountIds[0]! : null;
}

const productionDeps: DepositDeps = {
  resolveApiCredits: async (payer) => {
    const withCredits = await prisma.apiCredits.findMany({
      where: { accountId: { in: await accountIdsHoldingWallet("STARKNET", payer) } },
      select: { id: true, accountId: true },
    });
    const accountId = payingAccount(withCredits.map((credits) => credits.accountId));
    return withCredits.find((credits) => credits.accountId === accountId) ?? null;
  },
  recordUnattributed: async (input) => {
    await prisma.payment
      .create({
        data: {
          payer: input.payer,
          scheme: "starknet-transfer",
          network: "starknet",
          asset: input.asset,
          amountAtomic: input.amountAtomic.toString(),
          creditedAmount: 0,
          status: "UNATTRIBUTED",
          txHash: input.txHash,
          proofNonce: input.nonce,
        },
      })
      .catch((err) => {
        if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      });
  },
  existingPayment: async (nonce) => {
    const payment = await prisma.payment.findUnique({
      where: { proofNonce: nonce },
      select: { id: true, apiCreditsId: true },
    });
    return payment ? { paymentId: payment.id, apiCreditsId: payment.apiCreditsId } : null;
  },
  priceAt: defaultPriceAt,
  blockTimestamp: defaultBlockTimestamp,
  mdlnMultiplier: defaultMdlnMultiplier,
  creditAccount: defaultCreditAccount,
  settleUnattributed: defaultSettleUnattributed,
  settleForIntent: intentSettler({ store: prismaFundingStore, mdlnMultiplier: defaultMdlnMultiplier, readUsdPrices }),
};

export async function applyTreasuryDeposits(events: RawStarknetEvent[]): Promise<void> {
  if (!x402Config.treasury) return;
  for (const deposit of parseDepositEvents(events, x402Config.treasury)) {
    await creditDeposit(deposit, productionDeps);
  }
}

export async function creditFromTransaction(
  txHash: string,
  deps: DepositDeps = productionDeps,
  fetchReceipt: (hash: string) => Promise<DepositReceipt> = defaultFetchReceipt,
): Promise<{ credited: number; payments: CreditedPayment[] }> {
  if (!x402Config.treasury) return { credited: 0, payments: [] };

  const receipt = await fetchReceipt(normalizeHash(txHash));
  if (receipt.execution_status && receipt.execution_status !== "SUCCEEDED") return { credited: 0, payments: [] };
  if (receipt.finality_status && !FINALIZED_STATUSES.has(receipt.finality_status)) return { credited: 0, payments: [] };
  const deposits = parseDepositEvents(receipt.events ?? [], x402Config.treasury);

  let credited = 0;
  const payments: CreditedPayment[] = [];
  for (const deposit of deposits) {
    const payment = await creditDeposit(deposit, deps);
    if (payment) payments.push(payment);
    credited += 1;
  }
  return { credited, payments };
}

async function defaultFetchReceipt(hash: string): Promise<DepositReceipt> {
  return callRpc((provider) =>
    (provider as { getTransactionReceipt: (h: string) => Promise<DepositReceipt> }).getTransactionReceipt(hash),
  );
}
