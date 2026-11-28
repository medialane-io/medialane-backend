import type { Chain } from "@prisma/client";
import { ec, typedData as starknetTypedData } from "starknet";
import { siwsTypedData } from "@medialane/sdk/starknet";
import prisma from "../db/client.js";
import { verifyWalletSignature, type VerifyResult } from "./verify.js";
import { isDeployed, normalizeAddress } from "../utils/starknet.js";
import { signedBy } from "../utils/starkSignature.js";
import { GuardianUnavailableError } from "../utils/guardianCosign.js";
import { verifyHeldSignature } from "./verifyCosigned.js";
import type { HeldWallet } from "./heldWallet.js";
import { verifyToken } from "../utils/siwsToken.js";
import { provisioningKey } from "../utils/provisioningKey.js";
import { accountWallet } from "../utils/account.js";
import { createLogger } from "../utils/logger.js";

const log = createLogger("auth:wallet-proof");

declare const proven: unique symbol;

export interface ProvenWallet {
  readonly chain: Chain;
  readonly address: string;
  readonly [proven]: true;
}

const provenWallet = (chain: Chain, address: string): ProvenWallet =>
  ({ chain, address: normalizeAddress(chain, address) }) as ProvenWallet;

export function walletFromSignInToken(raw: string): ProvenWallet | null {
  const identity = verifyToken(raw);
  return identity ? provenWallet(identity.chain as Chain, identity.address) : null;
}

export async function walletFromAccountLink(accountId: string): Promise<ProvenWallet | null> {
  const address = await accountWallet(accountId);
  return address ? provenWallet("STARKNET", address) : null;
}

export function walletFromPlatformKey(chain: Chain, accountId: string): ProvenWallet {
  return provenWallet(chain, provisioningKey(accountId).walletAddress);
}

export type SiwsProofResult =
  | { ok: true; wallet: ProvenWallet }
  | { ok: false; status: 400 | 401 | 503; body: { error: string; message?: string } };

export interface SiwsProofInput {
  chain: Chain;
  wallet: string;
  nonce: string;
  signature: string[];
  newWalletOwnerKey?: string;
}

export interface SiwsProofDeps {
  verify: typeof verifyWalletSignature;
  isDeployed(address: string): Promise<boolean>;
}

export const recoveryProofDeps = (holder: HeldWallet): SiwsProofDeps => ({
  verify: ({ typedData, signature }) => verifyHeldSignature(holder, typedData, signature),
  isDeployed,
});

const NETWORK_UNAVAILABLE = {
  error: "network_unavailable",
  message: "The network can't be reached right now. Please try again in a moment.",
};

function signedByOwnerKey(wallet: string, nonce: string, signature: string[], ownerKey: string): VerifyResult {
  const invalid = { ok: false, reason: "invalid" } as const;
  if (signature.length !== 2) return invalid;
  try {
    const messageHash = starknetTypedData.getMessageHash(siwsTypedData(wallet, nonce), wallet);
    const parsed = new ec.starkCurve.Signature(BigInt(signature[0]!), BigInt(signature[1]!));
    return signedBy(parsed, messageHash, ownerKey) ? { ok: true } : invalid;
  } catch {
    return invalid;
  }
}

export async function consumeSiwsProof(
  params: SiwsProofInput,
  deps: SiwsProofDeps = { verify: verifyWalletSignature, isDeployed },
): Promise<SiwsProofResult> {
  const { chain, wallet, nonce, signature, newWalletOwnerKey } = params;

  const record = await prisma.siwsNonce.findUnique({ where: { nonce } });
  if (!record || record.expiresAt < new Date()) {
    if (record) await prisma.siwsNonce.delete({ where: { nonce } });
    return { ok: false, status: 400, body: { error: "nonce_expired" } };
  }
  if (record.walletAddress !== wallet) {
    return { ok: false, status: 400, body: { error: "wallet_mismatch" } };
  }

  let result: VerifyResult;
  try {
    result =
      newWalletOwnerKey !== undefined && !(await deps.isDeployed(wallet))
        ? signedByOwnerKey(wallet, nonce, signature, newWalletOwnerKey)
        : await deps.verify({ chain, address: wallet, typedData: siwsTypedData(wallet, nonce), signature });
  } catch (err) {
    log.error({ err, wallet, sigLength: signature.length }, "SIWS verify: signature verification threw");
    const deployed = await deps.isDeployed(wallet).catch(() => null);
    const guardianUnread = err instanceof GuardianUnavailableError;
    if (deployed === null || (guardianUnread && deployed)) return { ok: false, status: 503, body: NETWORK_UNAVAILABLE };
    if (!guardianUnread) return { ok: false, status: 401, body: { error: "invalid_signature" } };
    result = { ok: false, reason: "not_deployed" };
  }

  if (!result.ok) {
    if (result.reason === "not_deployed") {
      log.warn({ wallet }, "SIWS verify: wallet contract not deployed (counterfactual account)");
      return {
        ok: false,
        status: 400,
        body: { error: "account_not_deployed", message: "Check if your wallet is deployed on Starknet." },
      };
    }
    log.warn({ wallet }, "SIWS verify: signature does not prove the wallet");
    return { ok: false, status: 401, body: { error: "invalid_signature" } };
  }

  const { count } = await prisma.siwsNonce.deleteMany({ where: { nonce } });
  if (count === 0) return { ok: false, status: 400, body: { error: "nonce_expired" } };
  return { ok: true, wallet: provenWallet(chain, wallet) };
}
