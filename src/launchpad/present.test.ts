import { describe, expect, test } from "bun:test";
import { publicProgress, publicReport, publicRun } from "./present.js";
import type { RunReport } from "./run-store.js";

const guests = Array.from({ length: 30 }, (_, i) => `g${i}@x.com`);

const certificateSpec = {
  collection: { kind: "existing", collectionId: "1", contractAddress: "0x1" },
  terms: {
    licenseType: "CC BY-SA", commercialUse: "Yes", derivatives: "Share-Alike",
    attribution: "Required", territory: "Worldwide", aiPolicy: "Not Allowed", royalty: 0,
  },
  name: "Course completion",
  guests,
};

const report = (progress: unknown): RunReport => ({
  id: "run1",
  service: "certificate-emission",
  status: "CANCELLED",
  spec: certificateSpec,
  quote: null,
  creditsHeld: 0,
  creditsSpent: 0,
  progress,
  createdAt: new Date(0),
  refunded: 0,
  finishedAt: new Date(0),
});

describe("publicProgress", () => {
  test("a stored wallet shows as READY and a pending one stays as it is", () => {
    expect(publicProgress({ wallets: { "a@x.com": "0xa1", "b@x.com": { status: "PENDING" } }, batches: {} })).toEqual({
      wallets: { "a@x.com": "READY", "b@x.com": { status: "PENDING" } },
      batches: {},
    });
  });

  test("progress without wallets comes back unchanged", () => {
    expect(publicProgress({})).toEqual({});
    expect(publicProgress(null)).toBeNull();
    expect(publicProgress({ files: {} })).toEqual({ files: {} });
  });

  test("publicRun leaves the rest of the run as it is", () => {
    const run = { id: "run1", status: "RUNNING", progress: { wallets: { "a@x.com": "0xa1" } } };
    expect(publicRun(run)).toEqual({ id: "run1", status: "RUNNING", progress: { wallets: { "a@x.com": "READY" } } });
  });
});

describe("publicReport", () => {
  test("lists the guests of succeeded batches as delivered and the rest as not, with no wallet", () => {
    const wallets = Object.fromEntries(guests.map((g, i) => [g, `0xa${i + 1}`]));
    const shown = publicReport(report({ wallets, batches: { "0": { status: "SUCCEEDED", txHash: "0xfeed" } } }));
    expect(shown.recipients).toEqual(
      guests.map((recipient, i) => ({ recipient, status: i < 25 ? "DELIVERED" : "NOT_DELIVERED" })),
    );
    expect(JSON.stringify(shown)).not.toContain("0xa");
  });

  test("a guest whose wallet is still being prepared is not delivered", () => {
    const shown = publicReport(report({ wallets: { "g0@x.com": { status: "PENDING" } }, batches: {} }));
    expect(shown.recipients[0]).toEqual({ recipient: "g0@x.com", status: "NOT_DELIVERED" });
  });
});
