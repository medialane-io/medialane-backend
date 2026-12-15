import prismaDefault from "../db/client.js";
import type { Prisma, PrismaClient } from "@prisma/client";

export type LedgerDb = PrismaClient | Prisma.TransactionClient;

function inTransaction<T>(db: LedgerDb, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return "$transaction" in db ? (db as PrismaClient).$transaction(fn) : fn(db);
}

async function addIn(db: LedgerDb, apiCreditsId: string, credits: number, entry: { kind: "PAYMENT"; paymentId: string } | { kind: "GRANT"; note: string }) {
  await inTransaction(db, async (tx) => {
    await tx.apiCredits.update({ where: { id: apiCreditsId }, data: { creditBalance: { increment: credits } } });
    await tx.creditEntry.create({ data: { apiCreditsId, credits, ...entry }, select: { id: true } });
  });
}

export async function spend(apiCreditsId: string, credits: number, db: LedgerDb = prismaDefault): Promise<boolean> {
  const res = await db.apiCredits.updateMany({
    where: { id: apiCreditsId, creditBalance: { gte: credits } },
    data: { creditBalance: { decrement: credits } },
  });
  return res.count > 0;
}

export async function refund(apiCreditsId: string, credits: number, db: LedgerDb = prismaDefault): Promise<void> {
  await db.apiCredits.update({ where: { id: apiCreditsId }, data: { creditBalance: { increment: credits } } });
}

export function addPayment(db: LedgerDb, apiCreditsId: string, credits: number, paymentId: string) {
  return addIn(db, apiCreditsId, credits, { kind: "PAYMENT", paymentId });
}

export function grant(apiCreditsId: string, credits: number, note: string, db: LedgerDb = prismaDefault) {
  return addIn(db, apiCreditsId, credits, { kind: "GRANT", note });
}
