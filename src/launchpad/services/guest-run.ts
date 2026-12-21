import { RUN_BATCH_SIZE } from "../steps.js";
import { collectionImage, type FileRef, type NewCollection } from "./collection-metadata.js";
import { isInFlight, pinnedValue, type Pinned, type StepState } from "./step-state.js";

// The shape shared by runs that issue one token to each guest on a list:
// certificate emission and IP ticketing.

export interface GuestRunSpec {
  guests: string[];
  artwork?: FileRef;
  collection: NewCollection | { kind: "existing"; contractAddress: string };
}

export interface GuestRunProgress {
  collection?: { baseUri?: string; tx?: StepState; address?: string };
  artwork?: Pinned;
  collectionImage?: Pinned;
  tokenUri?: Pinned;
  wallets: Record<string, Pinned>;
  batches: Record<string, StepState>;
}

export function readGuestProgress<P extends GuestRunProgress>(raw: unknown): P {
  const p = (raw ?? {}) as Partial<P>;
  return { ...p, wallets: p.wallets ?? {}, batches: p.batches ?? {} } as P;
}

export function guestRunInFlight(progress: GuestRunProgress): boolean {
  return (
    isInFlight(progress.collection?.tx) ||
    Object.values(progress.wallets).some((w) => typeof w !== "string") ||
    Object.values(progress.batches).some(isInFlight)
  );
}

export function collectionAddressOf(spec: GuestRunSpec, progress: GuestRunProgress): string | null {
  if (spec.collection.kind === "existing") return spec.collection.contractAddress;
  return progress.collection?.address ?? null;
}

export function batchCount(spec: Pick<GuestRunSpec, "guests">): number {
  return Math.ceil(spec.guests.length / RUN_BATCH_SIZE);
}

export function batchGuests(spec: Pick<GuestRunSpec, "guests">, index: number): string[] {
  if (!Number.isInteger(index) || index < 0 || index >= batchCount(spec)) return [];
  return spec.guests.slice(index * RUN_BATCH_SIZE, (index + 1) * RUN_BATCH_SIZE);
}

export function allBatchesSucceeded(spec: Pick<GuestRunSpec, "guests">, batches: GuestRunProgress["batches"]): boolean {
  return Array.from({ length: batchCount(spec) }, (_, i) => batches[String(i)]).every((b) => b?.status === "SUCCEEDED");
}

export function deliveredGuests(spec: Pick<GuestRunSpec, "guests">, progress: Pick<GuestRunProgress, "batches">): string[] {
  return Array.from({ length: batchCount(spec) }, (_, i) => i)
    .filter((i) => progress.batches[String(i)]?.status === "SUCCEEDED")
    .flatMap((i) => batchGuests(spec, i));
}

export function guestCollectionImage(spec: GuestRunSpec): FileRef | null {
  return collectionImage(spec.collection, spec.artwork ? [spec.artwork.name] : []);
}

export function guestCollectionImageUri(spec: GuestRunSpec, progress: GuestRunProgress): string | null {
  if (spec.collection.kind !== "new" || !spec.collection.image) return null;
  if (spec.artwork?.name === spec.collection.image.name) return pinnedValue(progress.artwork);
  return pinnedValue(progress.collectionImage);
}

// Files still to upload: the artwork, then a collection image that is not the artwork.
export function missingGuestFiles(spec: GuestRunSpec, progress: GuestRunProgress): string[] {
  const missing: string[] = [];
  if (spec.artwork && !pinnedValue(progress.artwork)) missing.push(spec.artwork.name);
  const image = guestCollectionImage(spec);
  if (image && !pinnedValue(progress.collectionImage)) missing.push(image.name);
  return missing;
}
