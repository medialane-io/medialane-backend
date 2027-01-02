import prisma from "../db/client.js";
import { normalizeAddress } from "./starknet.js";
import { ACTIVE_IDENTITY, IDENTITY_SCHEME, emailValues, normalizeIdentityValue } from "./identity.js";
import type { Chain } from "@prisma/client";
import { keyIsOwner } from "../auth/linkedKey.js";
import type { ProvenWallet } from "../auth/walletProof.js";

export async function ensureApiCredits(accountId: string) {
  return prisma.apiCredits.upsert({
    where: { accountId },
    create: { accountId },
    update: {},
    select: { id: true, accountId: true, creditBalance: true },
  });
}

const WALLET_ORDER = [{ createdAt: "asc" as const }];

export async function accountWallet(accountId: string, chain: Chain = "STARKNET"): Promise<string | null> {
  const wallet = await prisma.identity.findFirst({
    where: { ...ACTIVE_IDENTITY, accountId, chain, scheme: IDENTITY_SCHEME.WALLET, address: { not: null } },
    orderBy: WALLET_ORDER,
    select: { address: true },
  });
  return wallet?.address ?? null;
}

/**
 * The wallet the account can act as. One brought from another app counts only while the key that
 * brought it is still an owner, so removing that key there ends what this account can do with it.
 */
export async function usableWallet(accountId: string, chain: Chain = "STARKNET"): Promise<string | null> {
  const wallet = await prisma.identity.findFirst({
    where: { ...ACTIVE_IDENTITY, accountId, chain, scheme: IDENTITY_SCHEME.WALLET, address: { not: null } },
    orderBy: WALLET_ORDER,
    select: { address: true, linkedOwnerGuid: true },
  });
  if (!wallet?.address) return null;
  const usable = wallet.linkedOwnerGuid === null || (await keyIsOwner(wallet.address, wallet.linkedOwnerGuid));
  return usable ? wallet.address : null;
}

export async function accountWallets(accountIds: string[], chain: Chain = "STARKNET"): Promise<Map<string, string>> {
  const wallets = await prisma.identity.findMany({
    where: { ...ACTIVE_IDENTITY, accountId: { in: accountIds }, chain, scheme: IDENTITY_SCHEME.WALLET, address: { not: null } },
    orderBy: WALLET_ORDER,
    select: { accountId: true, address: true },
  });
  const byAccount = new Map<string, string>();
  for (const w of wallets) {
    if (!byAccount.has(w.accountId)) byAccount.set(w.accountId, w.address!);
  }
  return byAccount;
}

export async function resolveAccountIdFromWallet(
  appId: string,
  chain: Chain,
  address: string,
): Promise<string | null> {
  const normalized = normalizeAddress(chain, address);
  const identity = await prisma.identity.findUnique({
    where: { appId_chain_address: { appId, chain, address: normalized }, ...ACTIVE_IDENTITY },
    select: { accountId: true },
  });
  return identity?.accountId ?? null;
}

export async function accountIdsHoldingWallet(chain: Chain, address: string): Promise<string[]> {
  const normalized = normalizeAddress(chain, address);
  const rows = await prisma.identity.findMany({
    where: { ...ACTIVE_IDENTITY, chain, address: normalized, scheme: IDENTITY_SCHEME.WALLET },
    select: { accountId: true },
  });
  return [...new Set(rows.map((row) => row.accountId))];
}

export async function isWalletLinkedToAccount(
  accountId: string,
  chain: Chain,
  address: string,
): Promise<boolean> {
  const normalized = normalizeAddress(chain, address);
  const identity = await prisma.identity.findFirst({
    where: { ...ACTIVE_IDENTITY, accountId, chain, address: normalized, scheme: IDENTITY_SCHEME.WALLET },
    select: { id: true },
  });
  return identity !== null;
}

export function generateAccountPublicId(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "acc_";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  for (const b of bytes) out += alphabet[b % 32];
  return out;
}

export const MAX_NEW_WALLETS_PER_DAY = 3;

export class WalletReplacementLimitError extends Error {
  constructor() {
    super("This account has replaced its wallet too often today");
    this.name = "WalletReplacementLimitError";
  }
}

export class WalletAlreadyAttachedError extends Error {
  constructor() {
    super("This account already has a wallet");
    this.name = "WalletAlreadyAttachedError";
  }
}

export class WalletInactiveError extends Error {
  constructor() {
    super("This wallet was replaced on its account and is no longer active");
    this.name = "WalletInactiveError";
  }
}

export class WalletOwnedElsewhereError extends Error {
  constructor() {
    super("This wallet belongs to another account");
    this.name = "WalletOwnedElsewhereError";
  }
}

export async function replaceWallet(params: {
  accountId: string;
  appId: string;
  wallet: ProvenWallet;
  limited?: boolean;
  provider?: string;
  linkedOwnerGuid?: string;
}): Promise<void> {
  const { chain, address } = params.wallet;
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`wallet-replace:${params.accountId}`}))::text`;
    const previous = await tx.identity.findFirst({
      where: { ...ACTIVE_IDENTITY, accountId: params.accountId, scheme: IDENTITY_SCHEME.WALLET },
      select: { id: true, address: true },
    });
    if (previous?.address === address) return;
    const known = await tx.identity.findUnique({
      where: { appId_chain_address: { appId: params.appId, chain, address } },
      select: { id: true, accountId: true },
    });
    if (known && known.accountId !== params.accountId) throw new WalletOwnedElsewhereError();
    if (params.limited !== false && known?.accountId !== params.accountId) {
      const recent = await tx.identity.count({
        where: { accountId: params.accountId, scheme: IDENTITY_SCHEME.WALLET, createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
      });
      if (recent >= MAX_NEW_WALLETS_PER_DAY) throw new WalletReplacementLimitError();
    }
    if (previous) await tx.identity.update({ where: { id: previous.id }, data: { status: "INACTIVE" } });
    if (known?.accountId === params.accountId) {
      await tx.identity.update({ where: { id: known.id }, data: { status: "ACTIVE" } });
    } else {
      await tx.identity.create({
        data: {
          accountId: params.accountId,
          scheme: IDENTITY_SCHEME.WALLET,
          provider: params.provider ?? "unknown",
          chain,
          address,
          appId: params.appId,
          linkedOwnerGuid: params.linkedOwnerGuid,
        },
      });
    }
  });
}

/** Whether the account brought this wallet from another app. That gives it no email recovery over the wallet. */
export async function walletIsLinked(accountId: string, address: string): Promise<boolean> {
  const link = await prisma.identity.findFirst({
    where: {
      accountId,
      chain: "STARKNET",
      scheme: IDENTITY_SCHEME.WALLET,
      address: normalizeAddress("STARKNET", address),
      linkedOwnerGuid: { not: null },
    },
    select: { id: true },
  });
  return link !== null;
}

export async function attachDeployedWallet(params: {
  accountId: string;
  appId: string;
  wallet: ProvenWallet;
  replace?: boolean;
  linkedOwnerGuid?: string;
}): Promise<void> {
  const { chain, address } = params.wallet;
  const provider = "mediawallet";
  const current = await accountWallet(params.accountId, chain);
  if (!current) {
    await ensureAccountForWallet({
      wallet: params.wallet,
      provider,
      appId: params.appId,
      linkToAccountId: params.accountId,
      linkedOwnerGuid: params.linkedOwnerGuid,
    });
    return;
  }
  if (normalizeAddress(chain, current) === address) return;
  if (!params.replace && (await usableWallet(params.accountId, chain))) throw new WalletAlreadyAttachedError();
  await replaceWallet({ ...params, provider });
}

/**
 * Attaches a wallet brought from another app, with the key that brought it. A wallet the account has
 * as its own stays its own; one it brought before takes the new key.
 */
export async function attachLinkedWallet(params: {
  accountId: string;
  appId: string;
  wallet: ProvenWallet;
  ownerGuid: string;
  replace?: boolean;
}): Promise<void> {
  const { ownerGuid: linkedOwnerGuid, ...attach } = params;
  await attachDeployedWallet({ ...attach, linkedOwnerGuid });
  await prisma.identity.updateMany({
    where: {
      accountId: params.accountId,
      scheme: IDENTITY_SCHEME.WALLET,
      chain: params.wallet.chain,
      address: params.wallet.address,
      linkedOwnerGuid: { not: null },
    },
    data: { linkedOwnerGuid },
  });
}

export async function replaceEmail(params: { accountId: string; appId: string; email: string }): Promise<void> {
  const email = normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, params.email);
  await prisma.$transaction(async (tx) => {
    const previous = await tx.identity.findFirst({
      where: { ...ACTIVE_IDENTITY, accountId: params.accountId, scheme: IDENTITY_SCHEME.EMAIL, appId: params.appId },
      select: { id: true, value: true },
    });
    if (previous) await tx.identity.update({ where: { id: previous.id }, data: { status: "INACTIVE" } });
    const known = await tx.identity.findFirst({
      where: { accountId: params.accountId, scheme: IDENTITY_SCHEME.EMAIL, appId: params.appId, value: email, status: "INACTIVE" },
      select: { id: true },
    });
    if (known) {
      await tx.identity.update({ where: { id: known.id }, data: { status: "ACTIVE" } });
    } else {
      await tx.identity.create({
        data: { accountId: params.accountId, scheme: IDENTITY_SCHEME.EMAIL, value: email, appId: params.appId },
      });
    }
  });
}

export async function ensureAccountForWallet(params: {
  wallet: ProvenWallet;
  provider?: string;
  appId: string;
  linkToAccountId?: string;
  linkedOwnerGuid?: string;
}): Promise<{ accountId: string; created: boolean }> {
  const { chain, address } = params.wallet;
  const provider = (params.provider ?? "unknown").toLowerCase();

  const existing = await prisma.identity.findUnique({
    where: { appId_chain_address: { appId: params.appId, chain, address } },
    select: { id: true, accountId: true, provider: true, status: true },
  });

  if (existing?.status === "INACTIVE") throw new WalletInactiveError();
  if (existing) {
    if (params.linkToAccountId && existing.accountId !== params.linkToAccountId) throw new WalletOwnedElsewhereError();
    if ((existing.provider === null || existing.provider === "unknown") && provider !== "unknown") {
      await prisma.identity.update({ where: { id: existing.id }, data: { provider } });
    }
    return { accountId: existing.accountId, created: false };
  }

  if (params.linkToAccountId) {
    const held = await prisma.identity.findFirst({
      where: { ...ACTIVE_IDENTITY, accountId: params.linkToAccountId, scheme: IDENTITY_SCHEME.WALLET },
      select: { id: true },
    });
    if (held) throw new WalletAlreadyAttachedError();
    await prisma.identity.create({
      data: {
        accountId: params.linkToAccountId,
        scheme: IDENTITY_SCHEME.WALLET,
        provider,
        chain,
        address,
        appId: params.appId,
        linkedOwnerGuid: params.linkedOwnerGuid,
      },
    });
    return { accountId: params.linkToAccountId, created: false };
  }

  const accountId = await prisma.$transaction(async (tx) => {
    let account: { id: string } | null = null;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        account = await tx.account.create({
          data: { publicId: generateAccountPublicId() },
          select: { id: true },
        });
        break;
      } catch (e: unknown) {
        lastErr = e;
      }
    }
    if (!account) throw lastErr ?? new Error("Failed to allocate Account publicId");

    await tx.identity.create({
      data: {
        accountId: account.id,
        scheme: IDENTITY_SCHEME.WALLET,
        provider,
        chain,
        address,
        appId: params.appId,
      },
    });

    await tx.accountProfile.create({ data: { accountId: account.id } });
    return account.id;
  });

  return { accountId, created: true };
}

export function liveEmailWhere(appId: string, values: string[]) {
  return {
    ...ACTIVE_IDENTITY,
    appId,
    scheme: IDENTITY_SCHEME.EMAIL,
    value: { in: values },
    account: { status: { not: "INACTIVE" as const } },
  };
}

export async function findLiveAccountIdByEmail(email: string, appId: string): Promise<string | null> {
  const identity = await prisma.identity.findFirst({
    where: liveEmailWhere(appId, emailValues(email)),
    select: { accountId: true },
  });
  return identity?.accountId ?? null;
}

export async function ensureAccountForEmail(
  email: string,
  appId: string,
  status: "ACTIVE" | "PENDING" = "ACTIVE",
): Promise<{ accountId: string; created: boolean }> {
  const value = normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, email);
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`${appId}:${IDENTITY_SCHEME.EMAIL}:${value}`}))::text`;
    const existing = await tx.identity.findFirst({
      where: liveEmailWhere(appId, emailValues(email)),
      select: { accountId: true },
    });
    if (existing) return { accountId: existing.accountId, created: false };
    const account = await tx.account.create({
      data: {
        publicId: generateAccountPublicId(),
        status,
        identities: { create: { scheme: IDENTITY_SCHEME.EMAIL, value, appId } },
      },
      select: { id: true },
    });
    return { accountId: account.id, created: true };
  });
}

export async function activateAccount(accountId: string): Promise<void> {
  await prisma.account.updateMany({
    where: { id: accountId, status: "PENDING" },
    data: { status: "ACTIVE", sessionsValidFrom: new Date() },
  });
}
