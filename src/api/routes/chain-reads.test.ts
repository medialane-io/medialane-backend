import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { hash } from "starknet";
import { getStarknetCoordinates } from "@medialane/sdk";
import type { AppEnv } from "../../types/hono.js";
import { createChainReadRoutes } from "./chain-reads.js";

const COIN = "0x" + "c".repeat(64);
const POP = "0x" + "d".repeat(64);

function build(results: Record<string, string[]>) {
  const calls: string[] = [];
  const provider = {
    callContract: async ({ entrypoint }: { entrypoint: string }) => {
      calls.push(entrypoint);
      const r = results[entrypoint];
      if (!r) throw new Error("no such entrypoint");
      return r;
    },
  };
  const app = new Hono<AppEnv>();
  app.route("/v1", createChainReadRoutes(() => provider as never));
  return { app, calls };
}

describe("chain reads", () => {
  test("coin guarantees are read from the coin contract", async () => {
    const { app } = build({
      is_launched: ["0x1"],
      get_team_allocation: ["0x64", "0x0"],
      total_supply: ["0x3e8", "0x0"],
      launched_at_block_number: ["0xa"],
      liquidity_type: ["0x1"],
    });
    const res = await app.request(`/v1/coins/${COIN}/guarantees`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ isLaunched: true, launchedAtBlock: 10, teamAllocationPercent: 10 });
  });

  test("a contract that is not a creator coin gives null", async () => {
    const { app } = build({});
    const res = await app.request(`/v1/coins/${COIN}/guarantees`);
    expect(await res.json()).toEqual({ data: null });
  });

  test("POP claim info is read from the collection", async () => {
    const { app } = build({ allowlist_root: ["0x5"], claim_end_time: ["0x64"] });
    const res = await app.request(`/v1/pop/${POP}/claim-info`);
    expect(await res.json()).toEqual({ data: { root: "0x5", claimEndTime: 100 } });
  });

  test("a POP read that fails gives null", async () => {
    const { app } = build({});
    const res = await app.request(`/v1/pop/${POP}/claim-info`);
    expect(await res.json()).toEqual({ data: null });
  });

  test("a drop's terms and supply are read from the drop contract, amounts as strings", async () => {
    const DROP = "0x" + "e".repeat(64);
    const { app } = build({
      organizer: ["0x1"],
      terms: ["0x64", "0xc8", "0x5", "0x0", "0x2", "0x3", "0x0"],
      allowlist_root: ["0x0"],
      max_supply: ["0xa", "0x0"],
      total_minted: ["0x4", "0x0"],
    });
    const res = await app.request(`/v1/drops/${DROP}/state`);
    expect((await res.json()).data).toMatchObject({
      startTime: 100,
      endTime: 200,
      price: "5",
      maxPerWallet: "3",
      allowlistRoot: "0x0",
      maxSupply: "10",
      totalMinted: "4",
    });
  });

  test("a drop read that fails gives null", async () => {
    const { app } = build({});
    const res = await app.request(`/v1/drops/${POP}/state`);
    expect(await res.json()).toEqual({ data: null });
  });
});

describe("asset origin", () => {
  const SN = getStarknetCoordinates("STARKNET");
  const pad = (h: string) => "0x" + BigInt(h).toString(16).padStart(64, "0");
  const NFT = "0x" + "a".repeat(64);
  const TICKET = "0x" + "b".repeat(64);
  const BROKEN = "0x" + "f".repeat(64);
  const HOLDER = "0x" + "1".repeat(64);

  const counted: Record<string, number> = {};
  const refused = () => Object.assign(new Error("Contract error"), { baseError: { code: 40, message: "Contract error" } });
  function buildOrigin(opts: { creator?: "burned" | "unreachable" } = {}) {
    for (const k of Object.keys(counted)) delete counted[k];
    const classes: Record<string, string> = { [pad(NFT)]: SN.ipNftClassHash, [pad(TICKET)]: SN.ipTicketCollectionClassHash };
    const views: Record<string, string[]> = {
      get_token_creator: ["0xabc"],
      get_token_registered_at: ["0x65"],
      owner: ["0x9"],
      get_ticket: ["0x64", "0x0", "0x3", "0x0", "0x1", "0x1", "0x1f4", "0x0", "0x0", "0x0"],
    };
    const provider = {
      getClassHashAt: async (address: string) => {
        counted.class = (counted.class ?? 0) + 1;
        const c = classes[pad(address)];
        if (!c) throw new Error("Contract not found");
        return c;
      },
      callContract: async ({ entrypoint }: { entrypoint: string }) => {
        counted[entrypoint] = (counted[entrypoint] ?? 0) + 1;
        if (entrypoint === "get_token_creator" && opts.creator === "burned") throw refused();
        if (entrypoint === "get_token_creator" && opts.creator === "unreachable") throw new TypeError("fetch failed");
        const r = views[entrypoint];
        if (!r) throw refused();
        return r;
      },
      getEvents: async () => ({ events: [{ keys: [hash.getSelectorFromName("Transfer"), "0x0", HOLDER, "0x7", "0x0"], data: [], block_number: 12 }] }),
      getBlockWithTxHashes: async () => ({ timestamp: 1234 }),
    };
    const app = new Hono<AppEnv>();
    app.route("/v1", createChainReadRoutes(() => provider as never));
    return app;
  }

  test("an IP NFT's origin is read live and cached for a day", async () => {
    const res = await buildOrigin().request(`/v1/assets/${NFT}/7/origin`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
    const { data } = await res.json();
    expect([data.origin.family, data.origin.creator, data.origin.createdAt, data.arrival]).toEqual(["ip-nft", pad("0xabc"), 101, null]);
  });

  test("a holder adds the arrival and makes the response private", async () => {
    const res = await buildOrigin().request(`/v1/assets/${NFT}/7/origin?holder=${HOLDER}`);
    expect(res.headers.get("cache-control")).toBe("private, max-age=60");
    expect((await res.json()).data.arrival).toEqual({ from: pad("0x0"), operator: null, at: 1234, minted: true });
  });

  test("a ticket's origin is cached for a minute", async () => {
    const res = await buildOrigin().request(`/v1/assets/${TICKET}/1/origin`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    expect((await res.json()).data.origin.creator).toBe(pad("0x9"));
  });

  test("a contract that fails gives data null", async () => {
    const res = await buildOrigin().request(`/v1/assets/${BROKEN}/1/origin`);
    expect(await res.json()).toEqual({ data: null });
  });

  test("a token id that is not a number is 400", async () => {
    expect((await buildOrigin().request(`/v1/assets/${NFT}/abc/origin`)).status).toBe(400);
  });

  test("a contract or holder that is not an address is 400", async () => {
    expect((await buildOrigin().request(`/v1/assets/nothex/1/origin`)).status).toBe(400);
    expect((await buildOrigin().request(`/v1/assets/${NFT}/7/origin?holder=nothex`)).status).toBe(400);
  });

  test("a batch keeps the order and nulls the failing id", async () => {
    const res = await buildOrigin().request(`/v1/assets/origins?ids=${NFT}:7,${BROKEN}:1,${TICKET}:1`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const { data } = await res.json();
    expect(data.map((o: { family: string } | null) => o?.family ?? null)).toEqual(["ip-nft", null, "ticket"]);
  });

  test("a batch with a failed id is cached for a minute only", async () => {
    const res = await buildOrigin().request(`/v1/assets/origins?ids=${NFT}:7,${BROKEN}:1`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
  });

  test("an origin missing its creator is cached for a minute only", async () => {
    const res = await buildOrigin({ creator: "burned" }).request(`/v1/assets/${NFT}/7/origin`);
    expect((await res.json()).data.origin.creator).toBeNull();
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
  });

  test("an origin the node could not read is null and not stored", async () => {
    const res = await buildOrigin({ creator: "unreachable" }).request(`/v1/assets/${NFT}/7/origin`);
    expect(await res.json()).toEqual({ data: null });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("a batch reads each collection's class and name once", async () => {
    await buildOrigin().request(`/v1/assets/origins?ids=${NFT}:7,${NFT}:8,${NFT}:9`);
    expect([counted.class, counted.name, counted.symbol, counted.get_token_creator]).toEqual([1, 1, 1, 3]);
  });

  test("a batch of fixed families is cached for a day", async () => {
    const res = await buildOrigin().request(`/v1/assets/origins?ids=${NFT}:7,${NFT}:8`);
    expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
  });

  test("a batch over 20 ids, a malformed id or no ids is 400", async () => {
    const app = buildOrigin();
    const many = Array.from({ length: 21 }, (_, i) => `${NFT}:${i}`).join(",");
    expect((await app.request(`/v1/assets/origins?ids=${many}`)).status).toBe(400);
    expect((await app.request(`/v1/assets/origins?ids=${NFT}:x`)).status).toBe(400);
    expect((await app.request(`/v1/assets/origins?ids=nothex:1`)).status).toBe(400);
    expect((await app.request(`/v1/assets/origins`)).status).toBe(400);
  });
});
