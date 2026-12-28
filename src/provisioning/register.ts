import type { Chain } from "@prisma/client";
import type { z } from "zod";
import type { provisioningRegisterSchema } from "@medialane/sdk/contract";
import { signWithPrivateKey } from "@medialane/sdk/starknet";
import { typedData as starknetTypedData } from "starknet";
import { walletFromPlatformKey } from "../auth/walletProof.js";
import { buildDeployment as buildSponsoredDeployment } from "../gas/deployment.js";
import { defaultClient, executeSponsoredDeploy } from "../gas/paymaster.js";
import { accountWallet, ensureAccountForEmail, ensureAccountForWallet, findLiveAccountIdByEmail } from "../utils/account.js";
import { IO_APP } from "../utils/caller.js";
import { IDENTITY_SCHEME, normalizeIdentityValue } from "../utils/identity.js";
import { provisioningKey, type ProvisioningKey } from "../utils/provisioningKey.js";
import { isDeployed, normalizeAddress } from "../utils/starknet.js";

export interface BusinessProvisioningDeps {
  findIoAccount: (email: string) => Promise<{ accountId: string; walletAddress: string | null } | null>;
  createIoAccount: (email: string) => Promise<string>;
  keyFor: (accountId: string) => ProvisioningKey;
  isDeployed: (walletAddress: string) => Promise<boolean>;
  buildDeployment: (owner: { ownerPubkey: string; ownerAddress: string }) => Promise<{ typedData: unknown; deployment: unknown }>;
  signTypedData: (privateKey: string, typedData: unknown, address: string) => string[];
  deployWallet: (input: { ownerAddress: string; typedData: unknown; signature: string[]; deployment: unknown }) => Promise<string>;
  linkWallet: (input: { chain: Chain; accountId: string }) => Promise<void>;
}

export type RegisterInput = z.infer<typeof provisioningRegisterSchema>;

export type RegisterResult =
  | { status: 200 | 201; walletAddress: string; reused: boolean }
  | { status: 502; message: string; sent: boolean };

export async function registerProvisioning(deps: BusinessProvisioningDeps, input: RegisterInput): Promise<RegisterResult> {
  const { chain } = input;
  const email = normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, input.email);

  const account = await deps.findIoAccount(email);
  if (account?.walletAddress) {
    return { status: 200, walletAddress: normalizeAddress(chain, account.walletAddress), reused: true };
  }

  const accountId = account?.accountId ?? (await deps.createIoAccount(email));
  const key = deps.keyFor(accountId);
  const walletAddress = normalizeAddress(chain, key.walletAddress);

  let sent = false;
  try {
    if (!(await deps.isDeployed(walletAddress))) {
      const built = await deps.buildDeployment({ ownerPubkey: key.publicKey, ownerAddress: walletAddress });
      sent = true;
      await deps.deployWallet({
        ownerAddress: walletAddress,
        typedData: built.typedData,
        signature: deps.signTypedData(key.privateKey, built.typedData, walletAddress),
        deployment: built.deployment,
      });
    }
  } catch (err) {
    return { status: 502, message: err instanceof Error ? err.message : "deploy_failed", sent };
  }

  await deps.linkWallet({ chain, accountId });
  return { status: 201, walletAddress, reused: false };
}

export const productionProvisioningDeps: BusinessProvisioningDeps = {
  findIoAccount: async (email) => {
    const accountId = await findLiveAccountIdByEmail(email, IO_APP);
    if (!accountId) return null;
    return { accountId, walletAddress: await accountWallet(accountId) };
  },
  createIoAccount: async (email) => (await ensureAccountForEmail(email, IO_APP)).accountId,
  keyFor: provisioningKey,
  isDeployed,
  buildDeployment: async (owner) => {
    const outcome = await buildSponsoredDeployment({ clientFactory: defaultClient }, owner);
    if (outcome.status !== 200) throw new Error(outcome.body.error);
    return { typedData: outcome.body.typedData, deployment: outcome.body.deployment };
  },
  signTypedData: (privateKey, typedData, address) =>
    signWithPrivateKey(privateKey, starknetTypedData.getMessageHash(typedData as never, address)),
  deployWallet: (input) => executeSponsoredDeploy(input),
  linkWallet: async ({ chain, accountId }) => {
    const wallet = walletFromPlatformKey(chain, accountId);
    await ensureAccountForWallet({ wallet, provider: "mediawallet", appId: IO_APP, linkToAccountId: accountId });
  },
};
