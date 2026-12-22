import prisma from "../db/client.js";
import { computeRewards, type ComputeSummary } from "../rewards/compute.js";
import { createLogger } from "../utils/logger.js";
import type { Loop } from "./schedule.js";

const log = createLogger("orchestrator:rewards-compute");

// Rewards are recomputed once per calendar month (UTC). The hourly check reads when scores were last
// written, so restarts and deploys never trigger an extra run.
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const BOOT_DELAY_MS = 120_000;

export function isDueThisMonth(lastComputedAt: Date | null, now: Date): boolean {
  if (!lastComputedAt) return true;
  return lastComputedAt < new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

let running = false;

export async function runComputeGuarded(dryRun = false): Promise<ComputeSummary | { skipped: true }> {
  if (running) return { skipped: true };
  running = true;
  try {
    return await computeRewards({ dryRun });
  } finally {
    running = false;
  }
}

async function recomputeIfDue(): Promise<void> {
  const latest = await prisma.userScore.findFirst({ orderBy: { computedAt: "desc" }, select: { computedAt: true } });
  if (!isDueThisMonth(latest?.computedAt ?? null, new Date())) return;
  const result = await runComputeGuarded(false);
  if ("skipped" in result) log.warn("Rewards compute already in flight — skipped tick");
  else log.info({ addresses: result.addresses, actions: result.actions }, "Rewards recomputed");
}

export const rewardsComputeLoop: Loop = {
  name: "rewards-compute",
  intervalMs: CHECK_INTERVAL_MS,
  bootDelayMs: BOOT_DELAY_MS,
  tick: recomputeIfDue,
};
