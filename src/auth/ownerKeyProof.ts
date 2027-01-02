import { getOwners, computeOwnerGuid, sameFelt } from "@medialane/sdk/starknet";
import { typedData as starknetTypedData, ec, type TypedData } from "starknet";
import type { VerifyResult } from "./verify.js";
import { createProvider, isDeployed } from "../utils/starknet.js";
import { signedBy } from "../utils/starkSignature.js";
import type { SiwsProofDeps } from "./walletProof.js";

const INVALID: VerifyResult = { ok: false, reason: "invalid" };

const ownersOnchain = async (address: string) => (await getOwners(createProvider(), address)).map((owner) => owner.guid);

/** Checks that `pubkey` signed the message and is an owner of the wallet onchain. The guardian takes no part. */
export function verifyOwnerKey(pubkey: string, ownerGuidsOf: (address: string) => Promise<string[]> = ownersOnchain): SiwsProofDeps["verify"] {
  return async ({ address, typedData, signature }) => {
    if (signature.length !== 2) return INVALID;
    const owners = await ownerGuidsOf(address);
    if (!owners.some((guid) => sameFelt(guid, computeOwnerGuid(pubkey)))) return INVALID;
    try {
      const parsed = new ec.starkCurve.Signature(BigInt(signature[0]!), BigInt(signature[1]!));
      return signedBy(parsed, starknetTypedData.getMessageHash(typedData as TypedData, address), pubkey) ? { ok: true } : INVALID;
    } catch {
      return INVALID;
    }
  };
}

export const ownerKeyProofDeps = (pubkey: string): SiwsProofDeps => ({ verify: verifyOwnerKey(pubkey), isDeployed });
