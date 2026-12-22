import { Hono } from "hono";
import { validated } from "../http/validate.js";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { createLogger } from "../../utils/logger.js";
import { ACTIONS, LEVELS } from "../../rewards/config.js";
import { pageQuery } from "@medialane/sdk/contract";

const log = createLogger("routes:rewards");

const rewards = new Hono();

const levels = [...LEVELS]
  .sort((a, b) => a.level - b.level)
  .map((l) => ({ level: l.level, name: l.name, xpRequired: l.xpRequired, badgeColor: l.badgeColor, description: l.description ?? null }));

rewards.get("/config", (c) => {
  const actions = [...ACTIONS]
    .sort((a, b) => a.type.localeCompare(b.type))
    .map((a) => ({ type: a.type, label: a.label, xp: a.xp, dailyCap: a.dailyCap }));
  return c.json({ data: { levels, actions } });
});

rewards.get("/batch", async (c) => {
  const raw = (c.req.query("addresses") ?? "").split(",").map((a) => a.trim()).filter(Boolean);
  if (raw.length === 0 || raw.length > 50) return c.json({ error: "Provide 1–50 addresses" }, 400);
  const addresses = raw.map((a) => normalizeAddress("STARKNET", a));
  const scores = await prisma.userScore.findMany({ where: { address: { in: addresses } } });
  const levelMap = new Map(levels.map((l) => [l.level, l]));
  const byAddress = new Map(scores.map((s) => [s.address, s]));
  const starter = levels[0] ?? { level: 1, name: "Starter", badgeColor: "#64748b" };
  return c.json({
    data: addresses.map((address) => {
      const s = byAddress.get(address);
      const lvl = s ? levelMap.get(s.currentLevel) ?? starter : starter;
      return {
        address,
        totalXp: s?.totalXp ?? 0,
        currentLevel: s?.currentLevel ?? 1,
        currentLevelName: lvl.name,
        badgeColor: lvl.badgeColor,
      };
    }),
  });
});

rewards.get("/:address", async (c) => {
  const address = normalizeAddress("STARKNET", c.req.param("address"));

  const score = await prisma.userScore.findUnique({ where: { address } });

  if (!score) {

    const starterLevel = levels[0] ?? { level: 1, name: "Starter", xpRequired: 0, badgeColor: "#64748b" };
    return c.json({
      data: {
        address,
        totalXp: 0,
        currentLevel: 1,
        currentLevelName: starterLevel.name,
        badgeColor: starterLevel.badgeColor,
        nextLevel: levels[1] ?? null,
        progressPct: 0,
        breakdown: {},
        computedAt: null,
      },
    });
  }

  const currentLevelData = levels.find((l) => l.level === score.currentLevel) ?? levels[0];
  const nextLevelData = levels.find((l) => l.level === score.currentLevel + 1) ?? null;

  let progressPct = 100;
  if (nextLevelData) {
    const xpIntoLevel = score.totalXp - (currentLevelData?.xpRequired ?? 0);
    const xpNeeded = nextLevelData.xpRequired - (currentLevelData?.xpRequired ?? 0);
    progressPct = Math.min(100, Math.round((xpIntoLevel / xpNeeded) * 100));
  }

  return c.json({
    data: {
      address,
      totalXp: score.totalXp,
      currentLevel: score.currentLevel,
      currentLevelName: currentLevelData?.name ?? "Starter",
      badgeColor: currentLevelData?.badgeColor ?? "#64748b",
      nextLevel: nextLevelData
        ? { level: nextLevelData.level, name: nextLevelData.name, xpRequired: nextLevelData.xpRequired }
        : null,
      progressPct,
      breakdown: score.breakdown,
      computedAt: score.computedAt,
    },
  });
});

rewards.get("/", validated("query", pageQuery({ defaultLimit: 50 })), async (c) => {
  const { page, limit, skip } = c.req.valid("query");

  const [total, scores] = await Promise.all([
    prisma.userScore.count(),
    prisma.userScore.findMany({
      orderBy: { totalXp: "desc" },
      skip,
      take: limit,
    }),
  ]);

  const levelMap = new Map(levels.map((l) => [l.level, l]));

  const accountIds = scores.map((s) => s.accountId).filter((id): id is string => id != null);
  const accounts = accountIds.length
    ? await prisma.account.findMany({
        where: { id: { in: accountIds } },
        select: { id: true, publicId: true },
      })
    : [];
  const publicIdByAccount = new Map(accounts.map((a) => [a.id, a.publicId]));

  return c.json({
    data: scores.map((s, i) => ({
      rank: skip + i + 1,
      address: s.address,
      accountId: s.accountId,
      publicId: s.accountId ? publicIdByAccount.get(s.accountId) ?? null : null,
      totalXp: s.totalXp,
      currentLevel: s.currentLevel,
      currentLevelName: levelMap.get(s.currentLevel)?.name ?? "Starter",
      badgeColor: levelMap.get(s.currentLevel)?.badgeColor ?? "#64748b",
    })),
    meta: { page, limit, total },
  });
});

export { rewards };
