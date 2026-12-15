import type { LaunchpadRunStatus, Prisma } from "@prisma/client";
import prisma from "../db/client.js";
import { ACTIVE_IDENTITY, IDENTITY_SCHEME } from "../utils/identity.js";
import { normalizeAddress } from "../utils/starknet.js";
import { refund, spend } from "../payments/ledger.js";
import type { RunQuote } from "./steps.js";
import { resolveRecipientWallets } from "../utils/recipientWallets.js";

export const REVERTED_STEP_CREDITS = 1;

export interface StoredRun {
  id: string;
  apiCreditsId: string;
  service: string;
  status: LaunchpadRunStatus;
  spec: unknown;
  quote: unknown;
  creditsHeld: number;
  creditsSpent: number;
  progress: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface RunReport extends Omit<StoredRun, "apiCreditsId" | "updatedAt" | "status"> {
  status: "COMPLETED" | "CANCELLED";
  refunded: number;
  finishedAt: Date;
}

export const STALE_PENDING_MS = 10 * 60 * 1000;

export type CheckoutOutcome = "paid" | "insufficient" | "not-draft";

export interface RunStore {
  create(input: { apiCreditsId: string; service: string; spec: unknown }): Promise<StoredRun>;
  updateDraft(id: string, apiCreditsId: string, spec: unknown): Promise<StoredRun | null>;
  get(id: string, apiCreditsId: string): Promise<StoredRun | null>;
  list(apiCreditsId: string): Promise<StoredRun[]>;
  cancelDraft(id: string, apiCreditsId: string): Promise<RunReport | null>;
  countProvisioned(guests: string[]): Promise<number>;
  checkout(input: {
    id: string;
    apiCreditsId: string;
    quote: RunQuote;
    paymentId?: string;
    progress: unknown;
  }): Promise<CheckoutOutcome>;
  balance(apiCreditsId: string): Promise<number>;
  reserve(input: {
    id: string;
    apiCreditsId: string;
    credits: number;
    path: string[];
    retryReverted?: boolean;
  }): Promise<boolean>;
  record(id: string, apiCreditsId: string, path: string[], value: unknown): Promise<void>;
  sweepStale(input: { id: string; apiCreditsId: string; paths: string[][]; olderThanMs: number }): Promise<number>;
  release(input: { id: string; apiCreditsId: string; credits: number; path: string[] }): Promise<void>;
  chargeReverted(input: { id: string; apiCreditsId: string; credits: number }): Promise<void>;
  ownsWallet(accountId: string, address: string): Promise<boolean>;
  complete(input: {
    id: string;
    apiCreditsId: string;
    status: "COMPLETED" | "CANCELLED";
  }): Promise<RunReport | null>;
}

const runSelect = {
  id: true,
  apiCreditsId: true,
  service: true,
  status: true,
  spec: true,
  quote: true,
  creditsHeld: true,
  creditsSpent: true,
  progress: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function reportOf(run: StoredRun, status: RunReport["status"], refunded: number, finishedAt: Date): RunReport {
  const { apiCreditsId: _apiCreditsId, updatedAt: _updatedAt, ...rest } = run;
  return { ...rest, status, refunded, finishedAt };
}

async function deleteRun(
  db: Prisma.TransactionClient | typeof prisma,
  id: string,
  apiCreditsId: string,
  statuses: LaunchpadRunStatus[],
): Promise<StoredRun | null> {
  const [run] = await db.$queryRaw<StoredRun[]>`
    DELETE FROM "LaunchpadRun"
    WHERE "id" = ${id} AND "apiCreditsId" = ${apiCreditsId} AND "status"::text = ANY(${statuses})
    RETURNING "id", "apiCreditsId", "service", "status", "spec", "quote", "creditsHeld", "creditsSpent", "progress", "createdAt", "updatedAt"`;
  return run ?? null;
}

class CheckoutAbort extends Error {
  constructor(readonly outcome: CheckoutOutcome) {
    super(outcome);
  }
}

export const prismaRunStore: RunStore = {
  create: ({ apiCreditsId, service, spec }) =>
    prisma.launchpadRun.create({
      data: { apiCreditsId, service, spec: spec as Prisma.InputJsonValue },
      select: runSelect,
    }),

  async updateDraft(id, apiCreditsId, spec) {
    const res = await prisma.launchpadRun.updateMany({
      where: { id, apiCreditsId, status: "DRAFT" },
      data: { spec: spec as Prisma.InputJsonValue },
    });
    if (res.count === 0) return null;
    return prisma.launchpadRun.findUnique({ where: { id }, select: runSelect });
  },

  get: (id, apiCreditsId) => prisma.launchpadRun.findFirst({ where: { id, apiCreditsId }, select: runSelect }),

  list: (apiCreditsId) =>
    prisma.launchpadRun.findMany({
      where: { apiCreditsId },
      orderBy: { updatedAt: "desc" },
      take: 50,
      select: runSelect,
    }),

  async cancelDraft(id, apiCreditsId) {
    const run = await deleteRun(prisma, id, apiCreditsId, ["DRAFT"]);
    return run && reportOf(run, "CANCELLED", 0, new Date());
  },

  async countProvisioned(guests) {
    const wallets = await resolveRecipientWallets("STARKNET", guests);
    return wallets.filter((w) => w.walletAddress !== null).length;
  },

  async checkout({ id, apiCreditsId, quote, paymentId, progress }) {
    try {
      await prisma.$transaction(async (tx) => {
        const moved = await tx.launchpadRun.updateMany({
          where: { id, apiCreditsId, status: "DRAFT" },
          data: {
            status: "PAID",
            quote: quote as unknown as Prisma.InputJsonValue,
            creditsHeld: quote.total,
            paymentId: paymentId ?? null,
            progress: progress as Prisma.InputJsonValue,
          },
        });
        if (moved.count === 0) throw new CheckoutAbort("not-draft");

        const paid = await spend(apiCreditsId, quote.total, tx);
        if (!paid) throw new CheckoutAbort("insufficient");
      });
      return "paid";
    } catch (err) {
      if (err instanceof CheckoutAbort) return err.outcome;
      throw err;
    }
  },

  async balance(apiCreditsId) {
    const client = await prisma.apiCredits.findUnique({ where: { id: apiCreditsId }, select: { creditBalance: true } });
    return client?.creditBalance ?? 0;
  },

  async reserve({ id, apiCreditsId, credits, path, retryReverted }) {
    const statusPath = [...path, "status"];
    const count = await prisma.$executeRaw`
      UPDATE "LaunchpadRun"
      SET "creditsSpent" = "creditsSpent" + ${credits},
          "status" = 'RUNNING',
          "progress" = jsonb_set(
            "progress",
            ${path}::text[],
            jsonb_build_object('status', 'PENDING', 'at', ${new Date().toISOString()}::text, 'credits', ${credits}::int),
            true
          ),
          "updatedAt" = now()
      WHERE "id" = ${id}
        AND "apiCreditsId" = ${apiCreditsId}
        AND "status" IN ('PAID', 'RUNNING')
        AND "creditsSpent" + ${credits} <= "creditsHeld"
        AND (
          "progress" #> ${path}::text[] IS NULL
          OR (${retryReverted ?? false} AND "progress" #>> ${statusPath}::text[] = 'REVERTED')
        )`;
    return count > 0;
  },

  async record(id, apiCreditsId, path, value) {
    await prisma.$executeRaw`
      UPDATE "LaunchpadRun"
      SET "progress" = jsonb_set("progress", ${path}::text[], ${JSON.stringify(value)}::jsonb, true),
          "updatedAt" = now()
      WHERE "id" = ${id} AND "apiCreditsId" = ${apiCreditsId}`;
  },

  async sweepStale({ id, apiCreditsId, paths, olderThanMs }) {
    let released = 0;
    for (const path of paths) {
      const statusPath = [...path, "status"];
      const atPath = [...path, "at"];
      const creditsPath = [...path, "credits"];
      released += await prisma.$executeRaw`
        UPDATE "LaunchpadRun"
        SET "creditsSpent" = GREATEST("creditsSpent" - ("progress" #>> ${creditsPath}::text[])::int, 0),
            "progress" = "progress" #- ${path}::text[],
            "updatedAt" = now()
        WHERE "id" = ${id}
          AND "apiCreditsId" = ${apiCreditsId}
          AND "status" IN ('PAID', 'RUNNING')
          AND "progress" #>> ${statusPath}::text[] = 'PENDING'
          AND ("progress" #>> ${atPath}::text[])::timestamptz < now() - (${olderThanMs}::int * interval '1 millisecond')`;
    }
    return released;
  },

  async release({ id, apiCreditsId, credits, path }) {
    await prisma.$executeRaw`
      UPDATE "LaunchpadRun"
      SET "creditsSpent" = GREATEST("creditsSpent" - ${credits}, 0),
          "progress" = "progress" #- ${path}::text[],
          "updatedAt" = now()
      WHERE "id" = ${id} AND "apiCreditsId" = ${apiCreditsId}`;
  },

  async chargeReverted({ id, apiCreditsId, credits }) {
    await prisma.$transaction(async (tx) => {
      const run = await tx.launchpadRun.findFirst({ where: { id, apiCreditsId }, select: { id: true } });
      if (!run) return;
      const paid = await spend(apiCreditsId, REVERTED_STEP_CREDITS, tx);
      const returned = paid ? credits : Math.max(0, credits - REVERTED_STEP_CREDITS);
      await tx.$executeRaw`
        UPDATE "LaunchpadRun"
        SET "creditsSpent" = GREATEST("creditsSpent" - ${returned}, 0), "updatedAt" = now()
        WHERE "id" = ${id} AND "apiCreditsId" = ${apiCreditsId}`;
    });
  },

  async complete({ id, apiCreditsId, status }) {
    return prisma.$transaction(async (tx) => {
      const run = await deleteRun(tx, id, apiCreditsId, ["PAID", "RUNNING"]);
      if (!run) return null;
      const refunded = Math.max(0, run.creditsHeld - run.creditsSpent);
      if (refunded > 0) await refund(apiCreditsId, refunded, tx);
      return reportOf(run, status, refunded, new Date());
    });
  },

  async ownsWallet(accountId, address) {
    let normalized: string;
    try {
      normalized = normalizeAddress("STARKNET", address);
    } catch {
      return false;
    }
    const wallet = await prisma.identity.findFirst({
      where: { ...ACTIVE_IDENTITY, accountId, chain: "STARKNET", scheme: IDENTITY_SCHEME.WALLET, address: normalized },
      select: { id: true },
    });
    return wallet !== null;
  },
};
