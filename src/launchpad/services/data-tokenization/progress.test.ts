import { describe, expect, test } from "bun:test";
import { parseRunSpec } from "../index.js";
import { dataTokenization, type DataTokenizationSpec } from "./definition.js";
import { RUN_BATCH_SIZE } from "../../steps.js";
import {
  DOCUMENT_TRAIT,
  batchCount,
  emptyProgress,
  expectedFile,
  expectedFiles,
  itemMetadata,
  mintCount,
  mintsInBatch,
  nextStep,
  readProgress,
} from "./progress.js";

const CREATOR = "0x0123";

function catalog(items: unknown[], guests?: string[]): DataTokenizationSpec {
  const run = parseRunSpec("data-tokenization-erc721", {
    collection: { kind: "existing", collectionId: "1", contractAddress: "0x1" },
    terms: {
      licenseType: "CC BY-SA",
      commercialUse: "Yes",
      derivatives: "Share-Alike",
      attribution: "Required",
      territory: "Worldwide",
      aiPolicy: "Allowed",
      royalty: 5,
    },
    items,
    ...(guests ? { guests } : {}),
  });
  if (run.service !== "data-tokenization-erc721") throw new Error("unexpected service");
  return run.spec;
}

const doc = { name: "Report", ipType: "Documents", placement: "document", file: { name: "r.pdf", size: 11, type: "application/pdf" }, image: { name: "c.png", size: 12, type: "image/png" } };
const song = { name: "Song", ipType: "Audio", placement: "animation", file: { name: "s.mp3", size: 13, type: "audio/mpeg" }, image: { name: "c.png", size: 12, type: "image/png" } };
const photo = { name: "Photo", ipType: "Photography", placement: "image", file: { name: "p.jpg", size: 14, type: "image/jpeg" }, traits: [{ traitType: "Camera", value: "X100" }] };

const attr = (metadata: Record<string, unknown>, trait: string) =>
  (metadata.attributes as { trait_type: string; value: string }[]).find((a) => a.trait_type === trait)?.value;

describe("files a run expects", () => {
  test("a file named in the spec carries its declared size and type, and nothing else belongs to the run", () => {
    const spec = catalog([doc, song]);
    expect(expectedFile(spec, "r.pdf")).toEqual({ size: 11, type: "application/pdf" });
    expect(expectedFile(spec, "c.png")).toEqual({ size: 12, type: "image/png" });
    expect(expectedFile(spec, "other.pdf")).toBeNull();
  });
});

describe("item metadata follows the interoperability baseline", () => {
  const progress = {
    ...emptyProgress(),
    files: { "r.pdf": "ipfs://doc", "s.mp3": "ipfs://song", "c.png": "ipfs://cover", "p.jpg": "ipfs://photo" },
  };

  test("a document keeps its cover as the image and its file in the Document File trait", () => {
    const metadata = itemMetadata(catalog([doc]), 0, progress, CREATOR);
    expect(metadata.image).toBe("ipfs://cover");
    expect(metadata.animation_url).toBeUndefined();
    expect(attr(metadata, DOCUMENT_TRAIT)).toBe("ipfs://doc");
  });

  test("audio and video play from animation_url with the cover as the image", () => {
    const metadata = itemMetadata(catalog([song]), 0, progress, CREATOR);
    expect(metadata.image).toBe("ipfs://cover");
    expect(metadata.animation_url).toBe("ipfs://song");
  });

  test("an image is its own cover and keeps its traits and the run's terms", () => {
    const metadata = itemMetadata(catalog([photo]), 0, progress, CREATOR);
    expect(metadata.image).toBe("ipfs://photo");
    expect(attr(metadata, "Camera")).toBe("X100");
    expect(attr(metadata, "License")).toBe("CC BY-SA");
    expect(attr(metadata, "AI Policy")).toBe("Allowed");
    expect(attr(metadata, "Royalty")).toBe("5%");
    expect(attr(metadata, "Creator")).toBe(CREATOR);
  });

  test("metadata waits until the item's files are uploaded", () => {
    const partial = { ...emptyProgress(), files: { "r.pdf": "ipfs://doc", "c.png": { status: "PENDING" as const } } };
    expect(() => itemMetadata(catalog([doc]), 0, partial, CREATOR)).toThrow();
  });
});

describe("batches and resume", () => {
  const many = Array.from({ length: RUN_BATCH_SIZE + 2 }, (_, i) => ({
    ...photo,
    name: `Photo ${i}`,
    file: { name: `p${i}.jpg`, size: 10, type: "image/jpeg" },
  }));

  test("items split into batches of the run batch size", () => {
    const spec = catalog(many);
    expect(batchCount(spec)).toBe(2);
    expect(mintsInBatch(spec, 0)).toHaveLength(RUN_BATCH_SIZE);
    expect(mintsInBatch(spec, 1).map((m) => m.item)).toEqual([RUN_BATCH_SIZE, RUN_BATCH_SIZE + 1]);
    expect(mintsInBatch(spec, 2)).toEqual([]);
  });

  test("the next step walks uploads, metadata, then each batch, and repeats a reverted one", () => {
    const spec = catalog(many);
    const progress = emptyProgress();
    expect(nextStep(spec, progress).kind).toBe("upload");

    for (const item of many) progress.files[item.file.name] = `ipfs://${item.file.name}`;
    expect(nextStep(spec, progress)).toEqual({ kind: "metadata", items: many.map((_, i) => i) });

    many.forEach((_, i) => (progress.tokenUris[String(i)] = `ipfs://meta${i}`));
    expect(nextStep(spec, progress)).toEqual({ kind: "batch", index: 0 });

    progress.batches["0"] = { txHash: "0x1", status: "SUBMITTED" };
    expect(nextStep(spec, progress)).toEqual({ kind: "wait", index: 0 });

    progress.batches["0"] = { txHash: "0x1", status: "REVERTED" };
    expect(nextStep(spec, progress)).toEqual({ kind: "batch", index: 0 });

    progress.batches["0"] = { txHash: "0x2", status: "SUCCEEDED" };
    progress.batches["1"] = { txHash: "0x3", status: "SUCCEEDED" };
    expect(nextStep(spec, progress)).toEqual({ kind: "done" });
  });
});

describe("runs that create their own collection", () => {
  test("the collection comes after the uploads and waits while its transaction lands", () => {
    const run = parseRunSpec("data-tokenization-erc721", {
      collection: { kind: "new", name: "Archive", symbol: "ARC", image: { name: "cover.png", size: 9, type: "image/png" } },
      terms: {
        licenseType: "CC BY-SA", commercialUse: "Yes", derivatives: "Share-Alike",
        attribution: "Required", territory: "Worldwide", aiPolicy: "Allowed", royalty: 0,
      },
      items: [photo],
    });
    if (run.service !== "data-tokenization-erc721") throw new Error("unexpected service");
    const progress = emptyProgress();
    expect(nextStep(run.spec, progress)).toEqual({ kind: "upload", files: ["p.jpg", "cover.png"] });

    progress.files = { "p.jpg": "ipfs://photo", "cover.png": "ipfs://cover" };
    expect(nextStep(run.spec, progress)).toEqual({ kind: "collection" });

    progress.collection = { baseUri: "ipfs://c", tx: { txHash: "0x1", status: "SUBMITTED" } };
    expect(nextStep(run.spec, progress)).toEqual({ kind: "wait-collection" });

    progress.collection = { baseUri: "ipfs://c", tx: { txHash: "0x1", status: "REVERTED" } };
    expect(nextStep(run.spec, progress)).toEqual({ kind: "collection" });

    progress.collection = { baseUri: "ipfs://c", tx: { txHash: "0x2", status: "SUCCEEDED" }, collectionId: "9" };
    expect(nextStep(run.spec, progress).kind).toBe("metadata");
  });

  test("a collection image named like an item's file is that same file", () => {
    const run = parseRunSpec("data-tokenization-erc721", {
      collection: { kind: "new", name: "Archive", symbol: "ARC", image: { name: "p.jpg", size: 14, type: "image/jpeg" } },
      terms: {
        licenseType: "CC BY-SA", commercialUse: "Yes", derivatives: "Share-Alike",
        attribution: "Required", territory: "Worldwide", aiPolicy: "Allowed", royalty: 0,
      },
      items: [photo],
    });
    if (run.service !== "data-tokenization-erc721") throw new Error("unexpected service");
    expect([...expectedFiles(run.spec).keys()]).toEqual(["p.jpg"]);
  });
});

describe("minting to guests", () => {
  const photo2 = { ...photo, name: "Photo 2", file: { name: "p2.jpg", size: 14, type: "image/jpeg" } };
  const guests = Array.from({ length: 13 }, (_, i) => `g${i}@x.com`);

  test("every item goes to every guest, item by item, 25 mints per batch", () => {
    const spec = catalog([photo, photo2], guests);
    expect(mintCount(spec)).toBe(26);
    expect(batchCount(spec)).toBe(2);
    expect(mintsInBatch(spec, 0)[0]).toEqual({ item: 0, guest: "g0@x.com" });
    expect(mintsInBatch(spec, 0)[12]).toEqual({ item: 0, guest: "g12@x.com" });
    expect(mintsInBatch(spec, 0)[13]).toEqual({ item: 1, guest: "g0@x.com" });
    expect(mintsInBatch(spec, 1)).toEqual([{ item: 1, guest: "g12@x.com" }]);
  });

  test("without guests every mint goes to the owner", () => {
    expect(mintsInBatch(catalog([photo]), 0)).toEqual([{ item: 0, guest: null }]);
  });

  test("a run mints at most MAX_RUN_ITEMS tokens in all", () => {
    const many = Array.from({ length: 251 }, (_, i) => `m${i}@x.com`);
    expect(() => catalog([photo, photo2], many)).toThrow("at most 500");
    expect(catalog([photo, photo2], many.slice(0, 250)).guests).toHaveLength(250);
  });

  test("guests are lowercased and deduplicated", () => {
    expect(catalog([photo], ["Ana@X.com", "ana@x.com", "bruno@x.com"]).guests).toEqual(["ana@x.com", "bruno@x.com"]);
  });

  test("wallets come after metadata and before the batches", () => {
    const progress = { ...emptyProgress(), files: { "p.jpg": "ipfs://photo" }, tokenUris: { "0": "ipfs://m" } };
    expect(nextStep(catalog([photo], ["ana@x.com"]), progress)).toEqual({ kind: "wallets" });
    expect(nextStep(catalog([photo], ["ana@x.com"]), { ...progress, wallets: { "ana@x.com": "0xana" } })).toEqual({ kind: "batch", index: 0 });
    expect(nextStep(catalog([photo]), progress)).toEqual({ kind: "batch", index: 0 });
  });

  test("a run saved before guests existed reads with no guests and no wallets", () => {
    expect(catalog([photo]).guests).toEqual([]);
    expect(readProgress({ files: {}, tokenUris: {}, batches: {} }).wallets).toEqual({});
  });
});

describe("deliveredGuests", () => {
  const items = Array.from({ length: 13 }, (_, i) => ({ ...photo, name: `Photo ${i}`, file: { ...photo.file, name: `p${i}.jpg` } }));
  const succeeded = { status: "SUCCEEDED", txHash: "0x1" };

  test("a guest is delivered only when every batch holding one of their mints succeeded", () => {
    const spec = catalog(items, ["a@x.com", "b@x.com"]);
    expect(batchCount(spec)).toBe(2);
    const onlyFirst = readProgress({ batches: { "0": succeeded } });
    expect(dataTokenization.deliveredGuests(spec, onlyFirst)).toEqual(["a@x.com"]);
    const both = readProgress({ batches: { "0": succeeded, "1": succeeded } });
    expect(dataTokenization.deliveredGuests(spec, both)).toEqual(["a@x.com", "b@x.com"]);
  });

  test("a batch that is submitted, reverted or missing delivers no one", () => {
    const spec = catalog(items, ["a@x.com", "b@x.com"]);
    for (const batch of [{ status: "SUBMITTED", txHash: "0x1" }, { status: "REVERTED", txHash: "0x1" }, { status: "PENDING" }]) {
      expect(dataTokenization.deliveredGuests(spec, readProgress({ batches: { "0": batch } }))).toEqual([]);
    }
    expect(dataTokenization.deliveredGuests(spec, readProgress({}))).toEqual([]);
  });

  test("a run without guests delivers to no one", () => {
    const spec = catalog([photo]);
    expect(dataTokenization.deliveredGuests(spec, readProgress({ batches: { "0": succeeded } }))).toEqual([]);
  });
});
