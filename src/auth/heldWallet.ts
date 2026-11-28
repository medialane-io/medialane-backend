import prisma from "../db/client.js";
import { accountWallet } from "../utils/account.js";
import { IDENTITY_SCHEME } from "../utils/identity.js";
import { normalizeAddress } from "../utils/starknet.js";

declare const held: unique symbol;

export interface HeldWallet {
  readonly address: string;
  readonly [held]: true;
}

const heldWallet = (address: string) => ({ address: normalizeAddress("STARKNET", address) }) as HeldWallet;

export async function currentWalletOf(accountId: string): Promise<HeldWallet | null> {
  const address = await accountWallet(accountId);
  return address ? heldWallet(address) : null;
}

export async function walletInHistory(accountId: string, address: string): Promise<HeldWallet | null> {
  const link = await prisma.identity.findFirst({
    where: { accountId, chain: "STARKNET", scheme: IDENTITY_SCHEME.WALLET, address: normalizeAddress("STARKNET", address) },
    select: { address: true },
  });
  return link?.address ? heldWallet(link.address) : null;
}

export async function currentHolderAmong(address: string, accountIds: (string | undefined)[]): Promise<HeldWallet | null> {
  const wanted = normalizeAddress("STARKNET", address);
  for (const accountId of accountIds) {
    if (!accountId) continue;
    const wallet = await currentWalletOf(accountId);
    if (wallet?.address === wanted) return wallet;
  }
  return null;
}
