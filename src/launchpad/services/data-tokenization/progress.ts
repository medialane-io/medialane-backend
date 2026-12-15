import { buildAssetMetadata } from "@medialane/sdk";
import { RUN_BATCH_SIZE } from "../../steps.js";
import type { DataTokenizationSpec } from "./definition.js";

export const DOCUMENT_TRAIT = "Document File";

export type Reserved = { status: "PENDING" };
export type StepState = Reserved | { status: "SUBMITTED" | "SUCCEEDED" | "REVERTED"; txHash: string };
export type Pinned = string | Reserved;

export interface CollectionProgress {
  baseUri?: string;
  tx?: StepState;
  collectionId?: string;
}

export interface DataTokenizationProgress {
  files: Record<string, Pinned>;
  tokenUris: Record<string, Pinned>;
  wallets: Record<string, Pinned>;
  batches: Record<string, StepState>;
  collection?: CollectionProgress;
}

export type NextStep =
  | { kind: "collection" }
  | { kind: "wait-collection" }
  | { kind: "upload"; files: string[] }
  | { kind: "metadata"; items: number[] }
  | { kind: "wallets" }
  | { kind: "batch"; index: number }
  | { kind: "wait"; index: number }
  | { kind: "done" };

export function emptyProgress(): DataTokenizationProgress {
  return { files: {}, tokenUris: {}, wallets: {}, batches: {} };
}

export function readProgress(raw: unknown): DataTokenizationProgress {
  const p = (raw ?? {}) as Partial<DataTokenizationProgress>;
  return {
    files: p.files ?? {},
    tokenUris: p.tokenUris ?? {},
    wallets: p.wallets ?? {},
    batches: p.batches ?? {},
    collection: p.collection,
  };
}

export function pinnedValue(value: Pinned | undefined): string | null {
  return typeof value === "string" ? value : null;
}

export function isInFlight(state: StepState | undefined): boolean {
  return state?.status === "PENDING" || state?.status === "SUBMITTED";
}

export function canSubmit(state: StepState | undefined): boolean {
  return state === undefined || state.status === "REVERTED";
}

export function runInFlight(progress: DataTokenizationProgress): boolean {
  return (
    Object.values(progress.batches).some(isInFlight) ||
    isInFlight(progress.collection?.tx) ||
    Object.values(progress.wallets).some((w) => typeof w !== "string")
  );
}

export function collectionIdOf(spec: DataTokenizationSpec, progress: DataTokenizationProgress): string | null {
  if (spec.collection.kind === "existing") return spec.collection.collectionId;
  return progress.collection?.collectionId ?? null;
}

export interface ExpectedFile {
  size: number;
  type: string;
}

export function expectedFiles(spec: DataTokenizationSpec): Map<string, ExpectedFile> {
  const files = new Map<string, ExpectedFile>();
  for (const item of spec.items) {
    files.set(item.file.name, { size: item.file.size, type: item.file.type });
    if (item.image) files.set(item.image.name, { size: item.image.size, type: item.image.type });
  }
  const image = spec.collection.kind === "new" ? spec.collection.image : undefined;
  if (image && !files.has(image.name)) files.set(image.name, { size: image.size, type: image.type });
  return files;
}

export function expectedFile(spec: DataTokenizationSpec, name: string): ExpectedFile | null {
  return expectedFiles(spec).get(name) ?? null;
}

export function uploadedUri(progress: DataTokenizationProgress, name: string): string | null {
  return pinnedValue(progress.files[name]);
}

export interface Mint {
  item: number;
  guest: string | null;
}

export function mintCount(spec: DataTokenizationSpec): number {
  return spec.items.length * Math.max(1, spec.guests.length);
}

export function batchCount(spec: DataTokenizationSpec): number {
  return Math.ceil(mintCount(spec) / RUN_BATCH_SIZE);
}

export function mintsInBatch(spec: DataTokenizationSpec, index: number): Mint[] {
  if (!Number.isInteger(index) || index < 0 || index >= batchCount(spec)) return [];
  const perItem = Math.max(1, spec.guests.length);
  const start = index * RUN_BATCH_SIZE;
  const end = Math.min(start + RUN_BATCH_SIZE, mintCount(spec));
  return Array.from({ length: end - start }, (_, i) => {
    const k = start + i;
    return { item: Math.floor(k / perItem), guest: spec.guests[k % perItem] ?? null };
  });
}

export function itemMetadata(
  spec: DataTokenizationSpec,
  index: number,
  progress: DataTokenizationProgress,
  creator: string,
): Record<string, unknown> {
  const item = spec.items[index];
  if (!item) throw new Error(`No item ${index} in this run`);
  const fileUri = uploadedUri(progress, item.file.name);
  const coverUri = item.image ? uploadedUri(progress, item.image.name) : null;
  if (!fileUri || (item.placement !== "image" && !coverUri)) {
    throw new Error(`Item ${index} is waiting for its files`);
  }

  const templateTraits = [
    ...item.traits,
    ...(item.placement === "document" ? [{ traitType: DOCUMENT_TRAIT, value: fileUri }] : []),
  ];

  const built = buildAssetMetadata({
    name: item.name,
    description: item.description,
    imageUri: item.placement === "image" ? fileUri : coverUri,
    creator,
    ipType: item.ipType,
    licenseType: spec.terms.licenseType,
    commercialUse: spec.terms.commercialUse,
    derivatives: spec.terms.derivatives,
    attribution: spec.terms.attribution,
    geographicScope: spec.terms.territory,
    aiPolicy: spec.terms.aiPolicy,
    royalty: String(spec.terms.royalty),
    templateTraits,
  });

  return item.placement === "animation" ? { ...built, animation_url: fileUri } : { ...built };
}

export function nextStep(spec: DataTokenizationSpec, progress: DataTokenizationProgress): NextStep {
  const missing = [...expectedFiles(spec).keys()].filter((name) => !uploadedUri(progress, name));
  if (missing.length > 0) return { kind: "upload", files: missing };

  if (spec.collection.kind === "new" && !progress.collection?.collectionId) {
    return isInFlight(progress.collection?.tx) ? { kind: "wait-collection" } : { kind: "collection" };
  }

  const unpinned = spec.items.map((_, i) => i).filter((i) => !pinnedValue(progress.tokenUris[String(i)]));
  if (unpinned.length > 0) return { kind: "metadata", items: unpinned };
  if (spec.guests.some((guest) => !pinnedValue(progress.wallets[guest]))) return { kind: "wallets" };

  for (let index = 0; index < batchCount(spec); index++) {
    const batch = progress.batches[String(index)];
    if (canSubmit(batch)) return { kind: "batch", index };
    if (isInFlight(batch)) return { kind: "wait", index };
  }
  return { kind: "done" };
}

export function deliveredGuests(spec: DataTokenizationSpec, progress: DataTokenizationProgress): string[] {
  const waiting = new Set<string>();
  for (let i = 0; i < batchCount(spec); i++) {
    if (progress.batches[String(i)]?.status === "SUCCEEDED") continue;
    for (const mint of mintsInBatch(spec, i)) if (mint.guest !== null) waiting.add(mint.guest);
  }
  return spec.guests.filter((guest) => !waiting.has(guest));
}
