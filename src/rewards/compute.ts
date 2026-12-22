import type { Prisma } from "@prisma/client";
import prisma from "../db/client.js";
import { createLogger } from "../utils/logger.js";
import { ACTIONS, LEVELS, type ActionType } from "./config.js";
import { readRewardActions } from "./chain.js";

const log = createLogger("rewards:compute");

export interface Score {
  address: string;
  totalXp: number;
  currentLevel: number;
  breakdown: Partial<Record<ActionType, number>>;
}

export function levelForXp(xp: number): number {
  let level = 1;
  for (const l of [...LEVELS].sort((a, b) => a.level - b.level)) {
    if (xp < l.xpRequired) break;
    level = l.level;
  }
  return level;
}

// XP from on-chain actions under the public rules: each action's XP, at most dailyCap of a type per address per UTC day.
export function scoreActions(actions: ReadonlyArray<{ address: string; type: ActionType; day: string }>): Score[] {
  const rules = new Map(ACTIONS.map((a) => [a.type as ActionType, a]));
  const perDay = new Map<string, number>();
  const breakdowns = new Map<string, Partial<Record<ActionType, number>>>();

  for (const { address, type, day } of actions) {
    const rule = rules.get(type);
    if (!rule) continue;
    const key = `${address}|${type}|${day}`;
    const count = perDay.get(key) ?? 0;
    if (rule.dailyCap !== null && count >= rule.dailyCap) continue;
    perDay.set(key, count + 1);
    const breakdown = breakdowns.get(address) ?? {};
    breakdown[type] = (breakdown[type] ?? 0) + rule.xp;
    breakdowns.set(address, breakdown);
  }

  return [...breakdowns].map(([address, breakdown]) => {
    const totalXp = Object.values(breakdown).reduce((sum, xp) => sum + (xp ?? 0), 0);
    return { address, totalXp, currentLevel: levelForXp(totalXp), breakdown };
  });
}

export interface ComputeSummary {
  dryRun: boolean;
  addresses: number;
  actions: number;
  top10: Array<{ address: string; totalXp: number; level: number }>;
}

export async function computeRewards(opts: { dryRun?: boolean } = {}): Promise<ComputeSummary> {
  const dryRun = opts.dryRun ?? false;
  const actions = await readRewardActions();
  const scores = scoreActions(actions);
  const top10 = [...scores]
    .sort((a, b) => b.totalXp - a.totalXp)
    .slice(0, 10)
    .map((s) => ({ address: s.address, totalXp: s.totalXp, level: s.currentLevel }));
  log.info({ actions: actions.length, addresses: scores.length, dryRun }, "Scored on-chain actions");

  if (!dryRun) {
    await prisma.$transaction(
      async (tx) => {
        await tx.userScore.deleteMany({});
        await tx.userScore.createMany({
          data: scores.map((s) => ({ ...s, breakdown: s.breakdown as Prisma.InputJsonValue })),
        });
        await tx.$executeRaw`
          UPDATE "UserScore" us SET "accountId" = w."accountId"
          FROM "Identity" w
          WHERE w.scheme = 'wallet' AND w.status = 'ACTIVE' AND w."chain" = us."chain" AND w."address" = us."address"
        `;
      },
      { timeout: 120_000 },
    );
  }

  return { dryRun, addresses: scores.length, actions: actions.length, top10 };
}
