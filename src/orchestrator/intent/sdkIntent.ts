import type { IntentParamsByKind, ResolvedFeeConfig } from "@medialane/sdk";
import { buildIntent, resolveIntentInputs, type BuildableIntentKind, type IntentReaders } from "@medialane/sdk/starknet";
import { toIntentCall } from "./calls.js";
import { appFeeConfig, feeApplies, platformFeeConfig, type IntentBuildContext } from "./fee.js";
import { chainReaders } from "./readers.js";
import { sdkConfig } from "./sdkConfig.js";

const noPayment = async () => ({ paymentToken: "0x0", amount: "0" });
const withoutFee: Partial<IntentReaders> = { sponsorshipBidPayment: noPayment, sponsorshipProposalPayment: noPayment };

/** Builds a kind that needs no signature exactly as the SDK defines it, with the calling app's fee. */
export const sdkIntent =
  <K extends BuildableIntentKind>(kind: K) =>
  async (
    body: IntentParamsByKind[K],
    ctx: IntentBuildContext = { appId: "" },
    read: Partial<IntentReaders> = {},
    cfg: ResolvedFeeConfig = platformFeeConfig,
  ) => {
    const readers = { ...chainReaders, ...read, ...(feeApplies(ctx.appId, cfg) ? {} : withoutFee) };
    const inputs = await resolveIntentInputs(kind, body, readers);
    const { calls } = buildIntent(kind, body, inputs, { ...sdkConfig, feeConfig: appFeeConfig(ctx.appId, cfg) });
    return { calls: calls.map(toIntentCall) };
  };
