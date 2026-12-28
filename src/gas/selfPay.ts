import type { HeldWallet } from "../auth/heldWallet.js";
import type { VerifyResult } from "../auth/verify.js";
import { productionCosignHash } from "../utils/guardianCosign.js";
import { walletAccepts } from "../utils/selfPayTransaction.js";
import { callRpc } from "../utils/starknet.js";

export interface SelfPaySigning {
  cosign(holder: HeldWallet, transactionHash: string, ownerSignature: string[]): Promise<string[]>;
  verify(wallet: string, transactionHash: string, signature: string[]): Promise<VerifyResult>;
}

export const productionSelfPaySigning: SelfPaySigning = {
  cosign: productionCosignHash,
  verify: (wallet, transactionHash, signature) =>
    walletAccepts((request) => callRpc((provider) => provider.callContract(request)), wallet, transactionHash, signature),
};

