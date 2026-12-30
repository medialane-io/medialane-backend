import { RpcError, ec, typedData as starknetTypedData, type TypedData } from "starknet";
import { computeOwnerGuid, getGuardians, getOwners, signWithPrivateKey, type GuardianInfo, sameFelt } from "@medialane/sdk/starknet";
import { env } from "../config/env.js";
import { createLogger } from "./logger.js";
import { guardianKeyWith } from "./guardianKey.js";
import { createProvider, normalizeAddress } from "./starknet.js";
import { signedBy } from "./starkSignature.js";
import type { HeldWallet } from "../auth/heldWallet.js";
import { verifyWalletSignature, type VerifyResult } from "../auth/verify.js";
import { fundingTypedData } from "../funding/methods/chain-transfer.js";

const log = createLogger("guardian-cosign");

export interface CosignDeps {
  secret: string;
  guardiansOf(address: string): Promise<GuardianInfo[]>;
  ownersOf(address: string): Promise<GuardianInfo[]>;
}

export class GuardianUnavailableError extends Error {
  constructor() {
    super("The wallet's guardian could not be read");
    this.name = "GuardianUnavailableError";
  }
}

export type Cosign = (holder: HeldWallet, typedData: unknown, ownerSignature: string[]) => Promise<string[]>;


async function read<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    log.warn({ err }, "wallet guardian could not be read");
    throw new GuardianUnavailableError();
  }
}

export async function cosign(
  deps: CosignDeps,
  wallet: string,
  typedData: unknown,
  ownerSignature: string[],
): Promise<string[]> {
  if (ownerSignature.length !== 2) return ownerSignature;
  let messageHash: string;
  try {
    messageHash = starknetTypedData.getMessageHash(typedData as TypedData, normalizeAddress("STARKNET", wallet));
  } catch (err) {
    log.warn({ err, wallet }, "guardian co-signature skipped");
    return ownerSignature;
  }
  return cosignHash(deps, wallet, messageHash, ownerSignature);
}

export async function cosignHash(
  deps: CosignDeps,
  wallet: string,
  messageHash: string,
  ownerSignature: string[],
): Promise<string[]> {
  if (ownerSignature.length !== 2) return ownerSignature;
  try {
    const address = normalizeAddress("STARKNET", wallet);
    const key = deps.secret.length >= 32 ? guardianKeyWith(deps.secret, address) : null;
    const guarded =
      key !== null &&
      (await read(() => deps.guardiansOf(address))).some((guardian) => sameFelt(guardian.guid, computeOwnerGuid(key.publicKey)));
    const guardianSignature = guarded ? signWithPrivateKey(key.privateKey, messageHash) : [];
    const owners = await read(() => deps.ownersOf(address));

    if (owners.length === 1 && owners[0]!.type === "Starknet") return [...ownerSignature, ...guardianSignature];

    const signature = new ec.starkCurve.Signature(BigInt(ownerSignature[0]!), BigInt(ownerSignature[1]!));
    const signer = owners.find((owner) => owner.type === "Starknet" && signedBy(signature, messageHash, owner.storedValue));
    if (!signer) return ownerSignature;
    const signed = ["0x0", signer.storedValue, ...ownerSignature];
    return guarded ? ["0x2", ...signed, "0x0", key.publicKey, ...guardianSignature] : ["0x1", ...signed];
  } catch (err) {
    if (err instanceof GuardianUnavailableError) throw err;
    log.warn({ err, wallet }, "guardian co-signature skipped");
    return ownerSignature;
  }
}

export async function emptyWithoutEntrypoint<T>(read: () => Promise<T[]>): Promise<T[]> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof RpcError && err.isType("ENTRYPOINT_NOT_FOUND")) return [];
    throw err;
  }
}

const productionDeps = (): CosignDeps => ({
  secret: env.GUARDIAN_SECRET,
  guardiansOf: (address) => emptyWithoutEntrypoint(() => getGuardians(createProvider(), address)),
  ownersOf: (address) => emptyWithoutEntrypoint(() => getOwners(createProvider(), address)),
});

export const productionCosign: Cosign = (holder, typedData, ownerSignature) =>
  cosign(productionDeps(), holder.address, typedData, ownerSignature);

export const productionCosignHash = (holder: HeldWallet, messageHash: string, ownerSignature: string[]): Promise<string[]> =>
  cosignHash(productionDeps(), holder.address, messageHash, ownerSignature);

/** Checks any wallet's signature of a message this server built. The co-signature is used for the check and never returned. */
export async function verifySignerCosigned(input: { address: string; typedData: unknown; signature: string[] }): Promise<VerifyResult> {
  const { address, typedData } = input;
  const signature = await cosign(productionDeps(), address, typedData, input.signature);
  return verifyWalletSignature({ chain: "STARKNET", address, typedData, signature });
}

export async function verifyPayerSignature(input: { intentId: string; payer: string; signature: string[] }): Promise<VerifyResult> {
  const typedData = fundingTypedData({ intentId: input.intentId, payer: input.payer });
  return verifySignerCosigned({ address: input.payer, typedData, signature: input.signature });
}
