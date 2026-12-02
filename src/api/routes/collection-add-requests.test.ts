import { describe, expect, test } from "bun:test";
import type { TokenStandard } from "@prisma/client";
import { requestCollectionAdd } from "./collection-add-requests.js";

const ADDRESS = "0x057b4f2390e6239194aa04608133e7d6652d31de318d3b7dfcd63db440579fc1";

function fakeDeps(indexed: boolean, standard: TokenStandard | null) {
  const upserts: unknown[] = [];
  let detected = 0;
  const deps = {
    db: {
      collection: { findUnique: async () => (indexed ? { id: "c1" } : null) },
      collectionAddRequest: { upsert: async (args: unknown) => (upserts.push(args), args) },
    } as never,
    detect: async () => ((detected += 1), standard),
  };
  return { deps, upserts, detected: () => detected };
}

describe("a request to add a collection to Medialane", () => {
  test("for a collection already indexed is answered as indexed, with no chain read and no write", async () => {
    const { deps, upserts, detected } = fakeDeps(true, "ERC721");
    expect(await requestCollectionAdd(deps, ADDRESS)).toBe("INDEXED");
    expect(detected()).toBe(0);
    expect(upserts).toEqual([]);
  });

  test("for an NFT contract is stored once and counted on every request", async () => {
    const { deps, upserts } = fakeDeps(false, "ERC1155");
    expect(await requestCollectionAdd(deps, ADDRESS)).toBe("REQUESTED");
    expect(upserts).toEqual([
      {
        where: { chain_contractAddress: { chain: "STARKNET", contractAddress: ADDRESS } },
        create: { chain: "STARKNET", contractAddress: ADDRESS, standard: "ERC1155" },
        update: { requestCount: { increment: 1 }, standard: "ERC1155" },
      },
    ]);
  });

  test("for an address that is not an NFT contract is refused and nothing is stored", async () => {
    const { deps, upserts } = fakeDeps(false, null);
    expect(await requestCollectionAdd(deps, ADDRESS)).toBe("NOT_NFT");
    expect(upserts).toEqual([]);
  });
});
