import { buildAssetMetadata } from "@medialane/sdk";
import { canSubmit, isInFlight, pinnedValue } from "../step-state.js";
import type { CertificateEmissionSpec } from "./definition.js";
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

export type CertificateEmissionProgress = GuestRunProgress;

export type NextStep =
  | { kind: "collection" }
  | { kind: "wait-collection" }
  | { kind: "upload"; files: string[] }
  | { kind: "certificate-metadata" }
  | { kind: "wallets" }
  | { kind: "batch"; index: number }
  | { kind: "wait"; index: number }
  | { kind: "done" };

export const readProgress = (raw: unknown): CertificateEmissionProgress => readGuestProgress(raw);
export const runInFlight = guestRunInFlight;
export const certificateCollectionImage = guestCollectionImage;
export const certificateCollectionImageUri = guestCollectionImageUri;

export function certificateMetadata(spec: CertificateEmissionSpec, progress: CertificateEmissionProgress, creator: string) {
  const imageUri = spec.artwork ? pinnedValue(progress.artwork) : null;
  if (spec.artwork && !imageUri) throw new Error("The certificate is waiting for its artwork");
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
  });
}

export function nextStep(spec: CertificateEmissionSpec, progress: CertificateEmissionProgress): NextStep {
  const missing = missingGuestFiles(spec, progress);
  if (missing.length > 0) return { kind: "upload", files: missing };
  if (!pinnedValue(progress.tokenUri)) return { kind: "certificate-metadata" };
  if (spec.collection.kind === "new" && !progress.collection?.address) {
    return isInFlight(progress.collection?.tx) ? { kind: "wait-collection" } : { kind: "collection" };
  }
  if (spec.guests.some((guest) => !pinnedValue(progress.wallets[guest]))) return { kind: "wallets" };

  for (let index = 0; index < batchCount(spec); index++) {
    const batch = progress.batches[String(index)];
    if (canSubmit(batch)) return { kind: "batch", index };
    if (isInFlight(batch)) return { kind: "wait", index };
  }
  return { kind: "done" };
}
