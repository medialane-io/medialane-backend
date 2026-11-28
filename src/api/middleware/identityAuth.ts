import type { Context, MiddlewareHandler, Next } from "hono";
import type { Chain } from "@prisma/client";
import prisma from "../../db/client.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { callerApp } from "../../utils/caller.js";
import { readSession } from "../../utils/accountSession.js";
import type { AppEnv } from "../../types/hono.js";
import { walletFromAccountLink, walletFromSignInToken, type ProvenWallet } from "../../auth/walletProof.js";
import { ACCOUNT_INACTIVE, SIGN_IN_REQUIRED } from "./sessionRefusal.js";

export type SessionLookup =
  | { verdict: "ok"; accountId: string; wallet: ProvenWallet | null }
  | { verdict: "inactive" | "invalid" };

export interface IdentityAuthDeps {
  isInactive(appId: string | null, chain: string, address: string): Promise<boolean>;
  session(raw: string): Promise<SessionLookup>;
}

const productionDeps: IdentityAuthDeps = {
  isInactive: async (appId, chain, address) => {
    if (!appId) return false;
    const wallet = await prisma.identity.findUnique({
      where: { appId_chain_address: { appId, chain: chain as Chain, address: normalizeAddress(chain as Chain, address) } },
      select: { status: true, account: { select: { status: true } } },
    });
    return wallet?.status === "INACTIVE" || wallet?.account.status === "INACTIVE";
  },
  session: async (raw) => {
    const read = await readSession(raw);
    if (read.verdict !== "ok") return { verdict: read.verdict };
    return { verdict: "ok", accountId: read.accountId, wallet: await walletFromAccountLink(read.accountId) };
  },
};


export function createIdentityAuth(deps: IdentityAuthDeps, options: { walletOptional?: boolean } = {}) {
  return async function identityAuth(c: Context, next: Next) {
    const authHeader = c.req.header("Authorization");
    if (authHeader?.startsWith("Bearer ")) {
      const wallet = walletFromSignInToken(authHeader.slice(7));
      if (!wallet) return c.json({ error: "Invalid or expired SIWS token" }, 401);
      if (await deps.isInactive(callerApp(c as unknown as Context<AppEnv>), wallet.chain, wallet.address)) {
        return c.json(ACCOUNT_INACTIVE, 403);
      }
      c.set("walletAddress", wallet.address);
      c.set("provenWallet", wallet);
      return next();
    }

    const sessionToken = c.req.header("x-account-session");
    if (!sessionToken) return c.json(SIGN_IN_REQUIRED, 401);

    const session = await deps.session(sessionToken);
    if (session.verdict === "inactive") return c.json(ACCOUNT_INACTIVE, 403);
    if (session.verdict !== "ok") return c.json(SIGN_IN_REQUIRED, 401);
    if (!session.wallet && !options.walletOptional) {
      return c.json({ error: "This account has no wallet yet", code: "wallet_required" }, 409);
    }

    c.set("sessionAccountId", session.accountId);
    if (session.wallet) {
      c.set("walletAddress", session.wallet.address);
      c.set("provenWallet", session.wallet);
    }
    return next();
  };
}

export type WalletEnv = { Variables: { provenWallet: ProvenWallet } };

export const identityAuth: MiddlewareHandler<WalletEnv> = createIdentityAuth(productionDeps);
export const identityAuthWalletOptional = createIdentityAuth(productionDeps, { walletOptional: true });
