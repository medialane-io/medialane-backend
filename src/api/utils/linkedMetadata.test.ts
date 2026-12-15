import { describe, expect, test } from "bun:test";
import { linkedMetadata } from "./linkedMetadata.js";

const deps = (overrides: Partial<Parameters<typeof linkedMetadata>[1]> = {}) => ({
  metadata: async (uri: string) => ({ description: `from ${uri}`, external_url: `https://site.test/${uri}` }),
  timeoutMs: 1000,
  ...overrides,
});

const link = (uri: string | null) => async () => uri;

describe("a token's description and external URL are read from its metadata", () => {
  test("the stored token URI is used", async () => {
    expect(await linkedMetadata(link("ipfs://stored"), deps())).toEqual({ description: "from ipfs://stored", externalUrl: "https://site.test/ipfs://stored" });
  });

  test("a token with no link gives none and reads nothing", async () => {
    let reads = 0;
    const counting = deps({ metadata: async () => { reads++; return { description: "d" }; } });
    expect(await linkedMetadata(link(null), counting)).toEqual({ description: null, externalUrl: null });
    expect(reads).toBe(0);
  });

  test("metadata kept on chain is read from the link the contract returns", async () => {
    const onchain = "data:application/json,{}";
    expect(await linkedMetadata(async () => onchain, deps())).toEqual({ description: `from ${onchain}`, externalUrl: `https://site.test/${onchain}` });
  });

  test("a failed chain read gives none instead of failing the page", async () => {
    const failing = async (): Promise<string | null> => { throw new Error("rpc down"); };
    expect(await linkedMetadata(failing, deps())).toEqual({ description: null, externalUrl: null });
  });

  test("a chain read that never answers returns no description after the wait", async () => {
    const hanging = () => new Promise<string | null>(() => {});
    expect(await linkedMetadata(hanging, { ...deps(), timeoutMs: 50 })).toEqual({ description: null, externalUrl: null });
  });

  test("metadata without a description or external URL gives none", async () => {
    expect(await linkedMetadata(link("ipfs://x"), deps({ metadata: async () => ({ name: "x" }) }))).toEqual({ description: null, externalUrl: null });
  });

  test("a failed read gives none instead of failing the page", async () => {
    const failing = deps({ metadata: async () => { throw new Error("gateway down"); } });
    expect(await linkedMetadata(link("ipfs://x"), failing)).toEqual({ description: null, externalUrl: null });
  });

  test("metadata that never arrives returns no description after the wait", async () => {
    const hanging = { ...deps({ metadata: () => new Promise<Record<string, unknown> | null>(() => {}) }), timeoutMs: 50 };
    expect(await linkedMetadata(link("ipfs://x"), hanging)).toEqual({ description: null, externalUrl: null });
  });

  test("metadata that arrives within the wait is served", async () => {
    const slow = {
      ...deps({ metadata: () => new Promise<Record<string, unknown> | null>((resolve) => setTimeout(() => resolve({ description: "d", external_url: "https://e.example" }), 20)) }),
      timeoutMs: 50,
    };
    expect(await linkedMetadata(link("ipfs://x"), slow)).toEqual({ description: "d", externalUrl: "https://e.example" });
  });
});
