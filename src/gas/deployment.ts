import { CallData, uint256 } from "starknet";
import { getCoordinates, getTokenBySymbol } from "@medialane/sdk";
import { buildSetFirstGuardianCall, deploymentIsMediaWallet, ownerConstructorCalldata, sameFelt, typedDataMatchesCalls } from "@medialane/sdk/starknet";
import { env } from "../config/env.js";
import { toIntentCall } from "../orchestrator/intent/calls.js";
import { guardianPubkeyWith } from "../utils/guardianKey.js";
import { createLogger } from "../utils/logger.js";
import { classifyPaymasterError, SPONSORED, type PaymasterClient } from "./paymaster.js";

const log = createLogger("gas:deployment");

export type DeploymentBuildOutcome =
  | { status: 200; body: { typedData: unknown; deployment: unknown; calls: unknown[] } }
  | { status: 500 | 502 | 503 | 400 | 422; body: { error: string; code: string; detail?: string } };

export function deploymentCalls(ownerAddress: string, guardianSecret: string = env.GUARDIAN_SECRET) {
  const guardian = guardianPubkeyWith(guardianSecret, ownerAddress);
  if (guardian) return [toIntentCall(buildSetFirstGuardianCall(ownerAddress, guardian))];
  const strk = getTokenBySymbol("STRK");
  if (!strk) throw new Error("STRK token not found in registry");
  return [{ contractAddress: strk.address, entrypoint: "transfer", calldata: CallData.compile([ownerAddress, uint256.bnToUint256(0)]) as string[] }];
}

export async function buildDeployment(
  deps: { clientFactory: () => PaymasterClient },
  body: { ownerPubkey: string; ownerAddress: string; salt?: string },
): Promise<DeploymentBuildOutcome> {
  const strk = getTokenBySymbol("STRK");
  if (!strk) return { status: 500, body: { error: "STRK token not found in registry", code: "sponsor_unavailable" } };

  const classHash = getCoordinates("STARKNET").mediaWalletClassHash;
  if (!classHash) {
    return { status: 500, body: { error: "Media Wallet class hash is not configured", code: "sponsor_unavailable" } };
  }

  const calls = deploymentCalls(body.ownerAddress);

  try {
    const prepared = (await deps.clientFactory().buildTransaction(
      {
        type: "deploy_and_invoke",
        deployment: {
          address: body.ownerAddress,
          class_hash: classHash,
          salt: body.salt ?? "0x0",
          calldata: ownerConstructorCalldata(body.ownerPubkey),
          version: 1,
        },
        invoke: {
          userAddress: body.ownerAddress,
          calls,
        },
      },
      SPONSORED,
    )) as { typed_data: unknown; deployment: unknown };

    return { status: 200, body: { typedData: prepared.typed_data, deployment: prepared.deployment, calls } };
  } catch (err) {
    const failure = classifyPaymasterError(err);
    log.warn({ err, status: failure.status }, "sponsored deploy build failed");
    return { status: failure.status, body: { error: failure.message, code: failure.code, detail: failure.detail } };
  }
}

function singleOwnerKey(deployment: unknown): string | null {
  const calldata = (deployment as { calldata: string[] }).calldata;
  const key = calldata[1];
  if (!key || calldata.length !== 3) return null;
  return ownerConstructorCalldata(key).every((value, i) => sameFelt(value, calldata[i])) ? key : null;
}

/** The owner key of a Media Wallet deployment we built, or null when it is anything else. */
export function sponsoredWalletOwner(body: { ownerAddress: string; typedData?: unknown; deployment?: unknown }): string | null {
  const classHash = getCoordinates("STARKNET").mediaWalletClassHash;
  if (!classHash || !deploymentIsMediaWallet(body.deployment, body.ownerAddress, classHash)) return null;
  if (!typedDataMatchesCalls(body.typedData, deploymentCalls(body.ownerAddress))) return null;
  return singleOwnerKey(body.deployment);
}
