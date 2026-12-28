import { describe, expect, mock, test } from "bun:test";
import type { Call } from "starknet";
import { starknet } from "@medialane/sdk/contract";
import { sameCalls } from "@medialane/sdk/starknet";
import fixtures from "./collections.fixtures.json";

const U128 = 1n << 128n;
const total = BigInt(fixtures.totalEditions);
const answers: Record<string, string[]> = {
  owner: [fixtures.owner],
  is_collection_owner: ["0x1"],
  total_editions: [`0x${(total % U128).toString(16)}`, `0x${(total / U128).toString(16)}`],
};
const real = await import("../../utils/starknet.js");
mock.module("../../utils/starknet.js", () => ({
  ...real,
  callRpc: async (fn: (provider: unknown) => unknown) =>
    fn({ callContract: async ({ entrypoint }: { entrypoint: string }) => answers[entrypoint] }),
}));

let indexed: string | null = null;
let lookups = 0;
mock.module("../../utils/collection.js", () => ({ resolveServiceForContract: async () => (lookups++, indexed) }));

const { buildMintIntent, buildCreateCollectionIntent, buildCreateTierIntent } = await import("./collection.js");

const routes = {
  mint: { schema: starknet.mintSchema, build: buildMintIntent },
  "create-collection": { schema: starknet.createCollectionSchema, build: buildCreateCollectionIntent },
  "create-tier": { schema: starknet.createTierSchema, build: buildCreateTierIntent },
};

interface Fixture {
  kind: keyof typeof routes;
  service?: string | null;
  params: Record<string, unknown>;
  calls: Call[];
}
const cases = Object.entries(fixtures.cases as unknown as Record<string, Fixture>);

const run = async (c: Fixture, params = c.params) => {
  const { schema, build } = routes[c.kind];
  return (await build(schema.parse(params) as never)).calls;
};

describe("collection transactions match the recorded ones", () => {
  for (const [name, c] of cases) {
    test(name, async () => {
      indexed = c.service ?? null;
      expect(sameCalls(await run(c), c.calls)).toBe(true);
    });
  }
});

describe("a mint that names its service", () => {
  for (const [name, c] of cases.filter(([, c]) => c.kind === "mint" && c.service)) {
    test(`${name} is the same transaction, without looking the collection up`, async () => {
      lookups = 0;
      expect(sameCalls(await run(c, { ...c.params, service: c.service }), c.calls)).toBe(true);
      expect(lookups).toBe(0);
    });
  }
});
