import { test, expect } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import {
  createWalletActivityRoutes,
  MAX_WALLET_ACTIVITY_ROWS,
  type WalletActivityDeps,
  type WalletActivityRow,
} from "./wallet-activity.js";

const ADDRESS = "0x0000000000000000000000000000000000000000000000000000000000000abc";
const OTHER_ADDRESS = "0x0000000000000000000000000000000000000000000000000000000000000999";

function baseDeps(overrides: Partial<WalletActivityDeps> = {}): WalletActivityDeps {
  return {
    getCursor: async () => ({ updatedAt: new Date() }),
    markViewed: async () => {},
    listActivity: async () => [makeRow()],
    enqueueSync: () => {},
    callerAddress: async () => ADDRESS,
    ...overrides,
  };
}

function makeApp(deps: WalletActivityDeps) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acc-1", status: "ACTIVE" });
    await next();
  });
  app.route("/v1/wallet-activity", createWalletActivityRoutes(deps));
  return app;
}

function makeRow(overrides: Partial<WalletActivityRow> = {}): WalletActivityRow {
  return {
    id: "a1", chain: "STARKNET", accountAddress: ADDRESS, type: "SEND",
    txHash: "0xtx", blockNumber: 175n, timestamp: new Date("2026-08-01T00:00:00Z"),
    tokenAddress: "0xtoken", amount: "100", counterparty: "0xother",
    tokenInAddress: null, amountIn: null, tokenOutAddress: null, amountOut: null,
    createdAt: new Date("2026-08-01T00:00:00Z"),
    ...overrides,
  };
}

test("returns activity for any address — no wallet-ownership check (public on-chain data)", async () => {
  const app = makeApp(baseDeps({ listActivity: async () => [makeRow()], callerAddress: async () => null }));

  const res = await app.request(`/v1/wallet-activity?address=${OTHER_ADDRESS}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: unknown[] };
  expect(body.data).toHaveLength(1);
});

test("serializes a real row (BigInt blockNumber) without throwing", async () => {
  const app = makeApp(baseDeps({ listActivity: async () => [makeRow({ blockNumber: 175n })] }));
  const res = await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: Array<{ blockNumber: string }> };
  expect(body.data[0].blockNumber).toBe("175");
});

test("400s when address is missing", async () => {
  const app = makeApp(baseDeps({ getCursor: async () => null, listActivity: async () => [] }));
  const res = await app.request("/v1/wallet-activity");
  expect(res.status).toBe(400);
});

test("no cursor yet (never synced) — still returns 200 with whatever's cached (empty) and enqueues a sync", async () => {
  const enqueued: Array<{ chain: string; accountAddress: string }> = [];
  const app = makeApp(baseDeps({
    getCursor: async () => null,
    listActivity: async () => [],
    enqueueSync: (chain, accountAddress) => { enqueued.push({ chain, accountAddress }); },
  }));
  const res = await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(res.status).toBe(200);
  expect(enqueued).toEqual([{ chain: "STARKNET", accountAddress: ADDRESS }]);
});

test("stale cursor (older than 2 minutes) enqueues a refresh but still returns immediately", async () => {
  let enqueued = false;
  const staleDate = new Date(Date.now() - 3 * 60 * 1000);
  const app = makeApp(baseDeps({ getCursor: async () => ({ updatedAt: staleDate }), enqueueSync: () => { enqueued = true; } }));
  const res = await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(res.status).toBe(200);
  expect(enqueued).toBe(true);
});

test("fresh cursor (within 2 minutes) does not enqueue a redundant sync", async () => {
  let enqueued = false;
  const freshDate = new Date(Date.now() - 30 * 1000);
  const app = makeApp(baseDeps({ getCursor: async () => ({ updatedAt: freshDate }), enqueueSync: () => { enqueued = true; } }));
  const res = await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(res.status).toBe(200);
  expect(enqueued).toBe(false);
});

test("caps how much history it asks for — an account's full lifetime activity is unbounded and would otherwise be loaded into memory in one response", async () => {
  let seenLimit: number | undefined;
  const app = makeApp(baseDeps({
    listActivity: async (_chain, _address, limit) => {
      seenLimit = limit;
      return [];
    },
  }));
  await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(seenLimit).toBe(MAX_WALLET_ACTIVITY_ROWS);
});

test("a chain the backend does not serve is a 400 and nothing is read or queued", async () => {
  let touched = false;
  const deps = baseDeps({
    getCursor: async () => {
      touched = true;
      return null;
    },
    markViewed: async () => {
      touched = true;
    },
    listActivity: async () => {
      touched = true;
      return [];
    },
    enqueueSync: () => {
      touched = true;
    },
    callerAddress: async () => {
      touched = true;
      return ADDRESS;
    },
  });
  for (const chain of ["base", "bogus", "all"]) {
    const res = await makeApp(deps).request(`/v1/wallet-activity?address=${ADDRESS}&chain=${chain}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid chain" });
  }
  expect(touched).toBe(false);
});

test("records a view when the signed-in caller is viewing their own wallet, so the background refresh follows views and not its own syncs", async () => {
  const viewed: string[] = [];
  const app = makeApp(baseDeps({
    markViewed: async (_chain, accountAddress) => { viewed.push(accountAddress); },
    callerAddress: async () => ADDRESS,
  }));
  await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(viewed).toEqual([ADDRESS]);
});

test("does not record a view on someone else's feed, so a caller cannot reset another wallet's unseen-activity state", async () => {
  const viewed: string[] = [];
  const app = makeApp(baseDeps({
    markViewed: async (_chain, accountAddress) => { viewed.push(accountAddress); },
    callerAddress: async () => ADDRESS,
  }));
  const res = await app.request(`/v1/wallet-activity?address=${OTHER_ADDRESS}`);
  expect(res.status).toBe(200);
  expect(viewed).toEqual([]);
});

test("does not record a view for an unauthenticated reader of a public feed", async () => {
  const viewed: string[] = [];
  const app = makeApp(baseDeps({
    markViewed: async (_chain, accountAddress) => { viewed.push(accountAddress); },
    callerAddress: async () => null,
  }));
  const res = await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(res.status).toBe(200);
  expect(viewed).toEqual([]);
});

test("a wallet with no cursor yet gets one from its first sync, so there is no view to record", async () => {
  const viewed: string[] = [];
  const app = makeApp(baseDeps({
    getCursor: async () => null,
    markViewed: async (_chain, accountAddress) => { viewed.push(accountAddress); },
    listActivity: async () => [],
  }));
  await app.request(`/v1/wallet-activity?address=${ADDRESS}`);
  expect(viewed).toEqual([]);
});
