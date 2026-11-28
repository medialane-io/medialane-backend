import { verifyWalletSignature, type VerifyResult } from "./verify.js";
import type { HeldWallet } from "./heldWallet.js";
import { productionCosign } from "../utils/guardianCosign.js";

export async function verifyHeldSignature(holder: HeldWallet, typedData: unknown, ownerSignature: string[]): Promise<VerifyResult> {
  const signature = await productionCosign(holder, typedData, ownerSignature);
  return verifyWalletSignature({ chain: "STARKNET", address: holder.address, typedData, signature });
}
