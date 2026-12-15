import { describe, expect, test } from "bun:test";
import { certificateEmission } from "./definition.js";
import { batchGuests, certificateMetadata, nextStep, readProgress } from "./progress.js";

const base = {
  collection: { kind: "existing", collectionId: "1", contractAddress: "0x1" },
  terms: {
    licenseType: "CC BY-SA", commercialUse: "Yes", derivatives: "Share-Alike",
    attribution: "Required", territory: "Worldwide", aiPolicy: "Not Allowed", royalty: 0,
  },
  name: "Course completion",
  guests: ["a@x.com", "b@x.com"],
};

const parse = (extra: Record<string, unknown> = {}) => certificateEmission.parseSpec({ ...base, ...extra });
const progress = (p: Record<string, unknown> = {}) => readProgress(p);

describe("the next step of a Certificate Emission run", () => {
  test("a new collection is created once the certificate's metadata is stored, then waits for its transaction", () => {
    const spec = parse({ collection: { kind: "new", name: "Cohort 1", symbol: "C1" } });
    expect(nextStep(spec, progress())).toEqual({ kind: "certificate-metadata" });
    expect(nextStep(spec, progress({ tokenUri: "ipfs://meta" }))).toEqual({ kind: "collection" });
    expect(
      nextStep(spec, progress({ tokenUri: "ipfs://meta", collection: { tx: { status: "SUBMITTED", txHash: "0x1" } } })),
    ).toEqual({ kind: "wait-collection" });
    expect(nextStep(spec, progress({ tokenUri: "ipfs://meta", collection: { address: "0xc" } }))).toEqual({ kind: "wallets" });
  });

  test("artwork is uploaded before the certificate's metadata is stored", () => {
    const spec = parse({ artwork: { name: "a.png", size: 3, type: "image/png" } });
    expect(nextStep(spec, progress())).toEqual({ kind: "upload", files: ["a.png"] });
    expect(nextStep(spec, progress({ artwork: "ipfs://art" }))).toEqual({ kind: "certificate-metadata" });
  });

  test("wallets come right after metadata — there is no tier step", () => {
    const spec = parse();
    expect(nextStep(spec, progress({ tokenUri: "ipfs://meta" }))).toEqual({ kind: "wallets" });
  });

  test("batches run once every guest has a wallet", () => {
    const spec = parse();
    const withWallets = progress({
      tokenUri: "ipfs://meta",
      wallets: { "a@x.com": "0xa", "b@x.com": "0xb" },
    });
    expect(nextStep(spec, withWallets)).toEqual({ kind: "batch", index: 0 });
    expect(batchGuests(spec, 0)).toEqual(["a@x.com", "b@x.com"]);
  });

  test("done once every batch has succeeded", () => {
    const spec = parse();
    const done = progress({
      tokenUri: "ipfs://meta",
      wallets: { "a@x.com": "0xa", "b@x.com": "0xb" },
      batches: { "0": { status: "SUCCEEDED", txHash: "0x9" } },
    });
    expect(nextStep(spec, done)).toEqual({ kind: "done" });
  });
});

describe("a certificate's metadata", () => {
  test("carries the content-licensing terms, but never a royalty trait", () => {
    const spec = parse();
    const metadata = certificateMetadata(spec, progress(), "0xcreator");
    const traitTypes = metadata.attributes.map((a) => a.trait_type);
    expect(traitTypes).toContain("License");
    expect(traitTypes).toContain("AI Policy");
    expect(traitTypes).toContain("Territory");
    expect(traitTypes).not.toContain("Royalty");
  });
});

describe("a new certificate collection's image", () => {
  test("is uploaded with the artwork before the collection", () => {
    const spec = parse({
      collection: { kind: "new", name: "Cohort", symbol: "C1", image: { name: "logo.png", size: 4, type: "image/png" } },
      artwork: { name: "a.png", size: 3, type: "image/png" },
    });
    expect(nextStep(spec, readProgress({}))).toEqual({ kind: "upload", files: ["a.png", "logo.png"] });
    expect(nextStep(spec, readProgress({ artwork: "ipfs://a", collectionImage: "ipfs://l", tokenUri: "ipfs://m" }))).toEqual({ kind: "collection" });
  });
});

describe("deliveredGuests", () => {
  const guests = Array.from({ length: 30 }, (_, i) => `g${i}@x.com`);
  const succeeded = { status: "SUCCEEDED", txHash: "0x1" };

  test("the guests of a succeeded batch are delivered, the others are not", () => {
    const spec = parse({ guests });
    expect(certificateEmission.deliveredGuests(spec, progress({ batches: { "0": succeeded } }))).toEqual(guests.slice(0, 25));
    expect(certificateEmission.deliveredGuests(spec, progress({ batches: { "0": succeeded, "1": succeeded } }))).toEqual(guests);
  });

  test("a batch that is submitted, reverted, pending or missing delivers no one", () => {
    const spec = parse({ guests });
    for (const batch of [{ status: "SUBMITTED", txHash: "0x1" }, { status: "REVERTED", txHash: "0x1" }, { status: "PENDING" }]) {
      expect(certificateEmission.deliveredGuests(spec, progress({ batches: { "0": batch } }))).toEqual([]);
    }
    expect(certificateEmission.deliveredGuests(spec, progress())).toEqual([]);
  });
});
