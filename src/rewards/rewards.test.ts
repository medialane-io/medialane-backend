import { describe, expect, test } from "bun:test";
import { normalizeAddress } from "../utils/starknet.js";
import type { RawStarknetEvent } from "../types/starknet.js";
import {
  SELECTOR,
  registryActions,
  erc1155FactoryEvent,
  popFactoryEvent,
  dropFactoryEvent,
  erc1155MintActions,
  popClaimActions,
  dropClaimActions,
  commentActions,
  coinActions,
  marketplace721,
  marketplace1155,
} from "./actions.js";
import { scoreActions, levelForXp } from "./compute.js";
import { ACTIONS, LEVELS } from "./config.js";

const A = "0xa1";
const B = "0xb2";
const C = "0xc3";
const addr = (felt: string) => normalizeAddress("STARKNET", felt);
const ev = (keys: string[], data: string[] = [], block = 7): RawStarknetEvent =>
  ({ keys, data, block_number: block, from_address: "0x1", transaction_hash: "0x2" }) as unknown as RawStarknetEvent;
const U256 = (n: string) => [n, "0x0"];
const TEXT = ["0x0", "0x0", "0x0"];

describe("on-chain action decoders", () => {
  test("registry: collection creation and mints credit the owner", () => {
    expect(registryActions(ev([SELECTOR.CollectionCreated, ...U256("0x1")], [A, ...TEXT, ...TEXT, ...TEXT]))).toEqual([
      { address: addr(A), type: "create_collection", block: 7 },
    ]);
    expect(registryActions(ev([SELECTOR.TokenMinted, ...U256("0x1"), ...U256("0x5")], [B, ...TEXT, "0x0"]))).toEqual([
      { address: addr(B), type: "mint_asset", block: 7 },
    ]);
    const batch = ev([SELECTOR.TokenMintedBatch, ...U256("0x1")], ["0x2", ...U256("0x1"), ...U256("0x2"), "0x2", A, B, "0x2", ...TEXT, ...TEXT, C, "0x5"]);
    expect(registryActions(batch).map((a) => a.address)).toEqual([addr(A), addr(B)]);
  });

  test("factories return the creator's action and the new collection", () => {
    expect(erc1155FactoryEvent(ev([SELECTOR.CollectionDeployed, C, A], [...TEXT, ...TEXT, ...TEXT]))).toEqual({
      actions: [{ address: addr(A), type: "create_collection", block: 7 }],
      collection: addr(C),
    });
    const pop = popFactoryEvent(ev([SELECTOR.CollectionCreated, ...U256("0x1"), A], [C, ...TEXT, ...TEXT, ...TEXT, "0x0"]));
    expect(pop).toEqual({ actions: [{ address: addr(A), type: "launch_launchpad", block: 7 }], collection: addr(C) });
    const terms = ["0x0", "0x0", ...U256("0x0"), "0x0", ...U256("0x0")];
    const drop = dropFactoryEvent(ev([SELECTOR.DropCreated, ...U256("0x1"), B], [C, ...TEXT, ...TEXT, ...TEXT, ...U256("0x64"), ...terms, "0x0"]));
    expect(drop).toEqual({ actions: [{ address: addr(B), type: "launch_launchpad", block: 7 }], collection: addr(C) });
  });

  test("collection events: mints, POP claims and drop claims", () => {
    expect(erc1155MintActions(ev([SELECTOR.IPMinted, ...U256("0x1"), A], [...U256("0x3"), ...TEXT, B, "0x0"]))).toEqual([
      { address: addr(A), type: "mint_asset", block: 7 },
    ]);
    expect(popClaimActions(ev([SELECTOR.Transfer, "0x0", B, ...U256("0x1")]))).toEqual([{ address: addr(B), type: "claim_pop", block: 7 }]);
    expect(popClaimActions(ev([SELECTOR.Transfer, A, B, ...U256("0x1")]))).toEqual([]);
    expect(dropClaimActions(ev([SELECTOR.Claimed, A], [...U256("0x2"), ...U256("0x1"), ...U256("0x0")]))).toEqual([
      { address: addr(A), type: "claim_drop", block: 7 },
    ]);
    expect(dropClaimActions(ev([SELECTOR.Issued, B], [...U256("0x1"), ...U256("0x3")]))[0]!.address).toBe(addr(B));
  });

  test("comments and coins", () => {
    expect(commentActions(ev([SELECTOR.CommentAdded, C, ...U256("0x1"), A, "0x4"], [...TEXT, "0x0"]))).toEqual([
      { address: addr(A), type: "comment", block: 7 },
    ]);
    expect(coinActions(ev([SELECTOR.CreatorCoinCreated], [B, "0x41", "0x42", ...U256("0x64"), C]))).toEqual([
      { address: addr(B), type: "launch_coin", block: 7 },
    ]);
  });

  test("orders: listings and offers by their on-chain kind", () => {
    const created = ev([SELECTOR.OrderCreated, "0x9", A]);
    const filled = ev([SELECTOR.OrderFulfilled, "0x9", A, B], [...U256("0x64"), "0x0", ...U256("0x0")]);
    expect(marketplace721.orderHash(filled)).toBe("0x9");
    expect(marketplace721.actions(created, "listing")).toEqual([{ address: addr(A), type: "list_asset", block: 7 }]);
    expect(marketplace721.actions(created, "offer")[0]!.type).toBe("make_offer");
    expect(marketplace721.actions(filled, "listing")).toEqual([{ address: addr(B), type: "buy_asset", block: 7 }]);
    expect(marketplace721.actions(filled, "offer").map((a) => [a.type, a.address])).toEqual([
      ["offer_accepted_seller", addr(B)],
      ["offer_accepted_buyer", addr(A)],
    ]);
    expect(marketplace721.actions(created, null)).toEqual([]);
    const filled1155 = ev([SELECTOR.OrderFulfilled, "0x9", A, B], ["0x1", "0x0", ...U256("0x64"), "0x0", ...U256("0x0")]);
    expect(marketplace1155.actions(filled1155, "listing")).toEqual([{ address: addr(B), type: "buy_asset", block: 7 }]);
  });

  test("other events and zero addresses earn nothing", () => {
    expect(registryActions(ev([SELECTOR.Transfer, A, B, ...U256("0x1")]))).toEqual([]);
    expect(commentActions(ev([SELECTOR.CommentAdded, C, ...U256("0x1"), "0x0", "0x4"], [...TEXT, "0x0"]))).toEqual([]);
  });
});

describe("scoring", () => {
  const xp = (type: string) => ACTIONS.find((a) => a.type === type)!.xp;

  test("sums XP per action and applies the daily cap per UTC day", () => {
    const comments = Array.from({ length: 7 }, () => ({ address: "a", type: "comment" as const, day: "2026-12-01" }));
    const scores = scoreActions([...comments, { address: "a", type: "comment", day: "2026-12-02" }, { address: "a", type: "launch_coin", day: "2026-12-01" }]);
    expect(scores).toEqual([
      { address: "a", totalXp: 6 * xp("comment") + xp("launch_coin"), currentLevel: levelForXp(6 * xp("comment") + xp("launch_coin")), breakdown: { comment: 6 * xp("comment"), launch_coin: xp("launch_coin") } },
    ]);
  });

  test("levels follow the XP thresholds", () => {
    const sorted = [...LEVELS].sort((a, b) => a.level - b.level);
    expect(levelForXp(0)).toBe(1);
    expect(levelForXp(sorted[2]!.xpRequired)).toBe(sorted[2]!.level);
    expect(levelForXp(sorted[2]!.xpRequired - 1)).toBe(sorted[1]!.level);
  });
});
