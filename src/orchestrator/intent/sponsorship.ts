import type { IntentParamsByKind, ResolvedFeeConfig } from "@medialane/sdk";
import { buildIntent, createSponsorshipReaders, resolveIntentInputs, type IntentReaders } from "@medialane/sdk/starknet";
import { callRpc } from "../../utils/starknet.js";
import { appFeeConfig, feeApplies, platformFeeConfig, type IntentBuildContext } from "./fee.js";
import { sdkConfig } from "./sdkConfig.js";

export type SponsorshipKind = Extract<keyof IntentParamsByKind, `sponsorship-${string}`>;
export type SponsorshipReaders = Pick<IntentReaders, "sponsorshipBidPayment" | "sponsorshipProposalPayment">;

export const sponsorshipReaders: SponsorshipReaders = {
  sponsorshipBidPayment: (offerId, sponsor) =>
    callRpc((provider) => createSponsorshipReaders(provider).sponsorshipBidPayment(offerId, sponsor)),
  sponsorshipProposalPayment: (proposalId) =>
    callRpc((provider) => createSponsorshipReaders(provider).sponsorshipProposalPayment(proposalId)),
};

const noPayment = async () => ({ paymentToken: "0x0", amount: "0" });
const withoutFee: SponsorshipReaders = { sponsorshipBidPayment: noPayment, sponsorshipProposalPayment: noPayment };

export const sponsorshipIntent =
  <K extends SponsorshipKind>(kind: K) =>
  async (
    body: IntentParamsByKind[K],
    ctx: IntentBuildContext = { appId: "" },
    read: SponsorshipReaders = sponsorshipReaders,
    cfg: ResolvedFeeConfig = platformFeeConfig,
  ) => {
    const readers = feeApplies(ctx.appId, cfg) ? read : withoutFee;
    const inputs = await resolveIntentInputs(kind, body, readers as IntentReaders);
    return buildIntent(kind, body, inputs, { ...sdkConfig, feeConfig: appFeeConfig(ctx.appId, cfg) });
  };
