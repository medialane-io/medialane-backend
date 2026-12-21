-- XP is read from Medialane contracts on-chain; no per-action history is stored.
DROP TABLE "PointEvent";

-- Scores from the previous rules are cleared, so the monthly check recomputes them from the chain at once.
DELETE FROM "UserScore";
