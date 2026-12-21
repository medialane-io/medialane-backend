import { buildAssetMetadata } from "@medialane/sdk";
import { canSubmit, isInFlight, pinnedValue, type StepState } from "../step-state.js";
import type { IpTicketingSpec } from "./definition.js";
import {
  batchCount,
  guestCollectionImage,
  guestCollectionImageUri,
  guestRunInFlight,
  missingGuestFiles,
  readGuestProgress,
  type GuestRunProgress,
} from "../guest-run.js";

export { batchCount, batchGuests, collectionAddressOf, deliveredGuests } from "../guest-run.js";

export interface IpTicketingProgress extends GuestRunProgress {
  tier?: { tx?: StepState; ticketId?: string };
}

export type NextStep =
  | { kind: "collection" }
  | { kind: "wait-collection" }
  | { kind: "upload"; files: string[] }
  | { kind: "ticket-metadata" }
  | { kind: "tier" }
  | { kind: "wait-tier" }
  | { kind: "wallets" }
  | { kind: "batch"; index: number }
  | { kind: "wait"; index: number }
  | { kind: "done" };

export const readProgress = (raw: unknown): IpTicketingProgress => readGuestProgress(raw);
export const ticketCollectionImage = guestCollectionImage;
export const collectionImageUri = guestCollectionImageUri;

export function runInFlight(progress: IpTicketingProgress): boolean {
  return guestRunInFlight(progress) || isInFlight(progress.tier?.tx);
}

export function ticketMetadata(spec: IpTicketingSpec, progress: IpTicketingProgress, creator: string) {
  const imageUri = spec.artwork ? pinnedValue(progress.artwork) : null;
  if (spec.artwork && !imageUri) throw new Error("The ticket is waiting for its artwork");
  return buildAssetMetadata({
    name: spec.name,
    description: spec.description,
    imageUri,
    creator,
    ipType: "Other",
    licenseType: spec.terms.licenseType,
    commercialUse: spec.terms.commercialUse,
    derivatives: spec.terms.derivatives,
    attribution: spec.terms.attribution,
    geographicScope: spec.terms.territory,
    aiPolicy: spec.terms.aiPolicy,
    royalty: String(spec.terms.royalty),
  });
}

export function nextStep(spec: IpTicketingSpec, progress: IpTicketingProgress): NextStep {
  const missing = missingGuestFiles(spec, progress);
  if (missing.length > 0) return { kind: "upload", files: missing };
  if (spec.collection.kind === "new" && !progress.collection?.address) {
    return isInFlight(progress.collection?.tx) ? { kind: "wait-collection" } : { kind: "collection" };
  }
  if (!pinnedValue(progress.tokenUri)) return { kind: "ticket-metadata" };
  if (!progress.tier?.ticketId) return isInFlight(progress.tier?.tx) ? { kind: "wait-tier" } : { kind: "tier" };
  if (spec.guests.some((guest) => !pinnedValue(progress.wallets[guest]))) return { kind: "wallets" };

  for (let index = 0; index < batchCount(spec); index++) {
    const batch = progress.batches[String(index)];
    if (canSubmit(batch)) return { kind: "batch", index };
    if (isInFlight(batch)) return { kind: "wait", index };
  }
  return { kind: "done" };
}
