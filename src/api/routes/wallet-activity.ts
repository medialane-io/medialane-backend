import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import type { Chain, WalletActivityType } from "@prisma/client";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { walletFromAccountLink, walletFromSignInToken } from "../../auth/walletProof.js";
import { readSession } from "../../utils/accountSession.js";
import { worker } from "../../orchestrator/worker.js";
import { STALE_AFTER_MS } from "../../walletActivity/freshness.js";
import { chainScope } from "../http/chain.js";

export interface WalletActivityRow {
  id: string;
  chain: Chain;
  accountAddress: string;
  type: WalletActivityType;
  txHash: string;
  blockNumber: bigint;
  timestamp: Date;
  tokenAddress: string | null;
  amount: string | null;
  counterparty: string | null;
  tokenInAddress: string | null;
  amountIn: string | null;
  tokenOutAddress: string | null;
  amountOut: string | null;
  createdAt: Date;
}

export const MAX_WALLET_ACTIVITY_ROWS = 200;

export interface HeaderReader {
  header(name: string): string | undefined;
}

export interface WalletActivityDeps {
  getCursor: (chain: Chain, accountAddress: string) => Promise<{ updatedAt: Date } | null>;
  markViewed: (chain: Chain, accountAddress: string) => Promise<void>;
  listActivity: (chain: Chain, accountAddress: string, limit: number) => Promise<WalletActivityRow[]>;
  enqueueSync: (chain: Chain, accountAddress: string) => void;
  callerAddress: (req: HeaderReader, chain: Chain) => Promise<string | null>;
}

export function serializeWalletActivity(row: WalletActivityRow) {
  return { ...row, blockNumber: row.blockNumber.toString() };
}

export function createWalletActivityRoutes(deps: WalletActivityDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.get("/", chainScope(), async (c) => {
    const addressParam = c.req.query("address");
    if (!addressParam) return c.json({ error: "address is required" }, 400);
    const chain = c.get("chain");
    const address = normalizeAddress(chain, addressParam);

    const cursor = await deps.getCursor(chain, address);
    if (cursor && (await deps.callerAddress(c.req, chain)) === address) await deps.markViewed(chain, address);
    const isStale = !cursor || Date.now() - cursor.updatedAt.getTime() > STALE_AFTER_MS;
    if (isStale) deps.enqueueSync(chain, address);

    const rows = await deps.listActivity(chain, address, MAX_WALLET_ACTIVITY_ROWS);
    return c.json({ data: rows.map(serializeWalletActivity) });
  });

  return app;
}

const productionDeps: WalletActivityDeps = {
  getCursor: (chain, accountAddress) =>
    prisma.walletActivityCursor.findUnique({
      where: { chain_accountAddress: { chain, accountAddress } },
      select: { updatedAt: true },
    }),
  markViewed: async (chain, accountAddress) => {
    await prisma.walletActivityCursor.updateMany({ where: { chain, accountAddress }, data: { viewedAt: new Date() } });
  },
  listActivity: (chain, accountAddress, limit) =>
    prisma.walletActivity.findMany({ where: { chain, accountAddress }, orderBy: { timestamp: "desc" }, take: limit }),
  enqueueSync: (chain, accountAddress) => worker.enqueue({ type: "WALLET_ACTIVITY_SYNC", chain, accountAddress }),
  callerAddress: async (req, chain) => {
    const auth = req.header("authorization");
    if (auth?.startsWith("Bearer ")) {
      const wallet = walletFromSignInToken(auth.slice(7));
      return wallet && wallet.chain === chain ? wallet.address : null;
    }
    const session = req.header("x-account-session");
    if (!session) return null;
    const read = await readSession(session);
    if (read.verdict !== "ok") return null;
    const wallet = await walletFromAccountLink(read.accountId);
    return wallet && wallet.chain === chain ? wallet.address : null;
  },
};

export const walletActivityRoutes = createWalletActivityRoutes(productionDeps);
