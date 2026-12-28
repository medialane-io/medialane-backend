import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AppEnv } from "../../types/hono.js";
import { provisioningKeyWith } from "../../utils/provisioningKey.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { billedCredits, billedUnits } from "../../payments/usage.js";
import type { BusinessProvisioningDeps } from "../../provisioning/register.js";
import { createBusinessProvisioningRoutes } from "./business-provisioning.js";

const SECRET = "c".repeat(64);

function makeApp(deps: BusinessProvisioningDeps) {
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "acc-biz", status: "ACTIVE" });
    c.set("apiCredits", { id: "biz-1", accountId: "acc-biz", creditBalance: 0 });
    await next();
  });
  app.route("/v1/business/provisioning", createBusinessProvisioningRoutes(deps));
  return app;
}

function billingApp(deps: BusinessProvisioningDeps) {
  const app = new Hono<AppEnv>();
  const billed: Array<{ units: number; credits: number | undefined }> = [];
  app.use("*", async (c, next) => {
    await next();
    billed.push({ units: billedUnits(c, 1), credits: billedCredits(c) });
  });
  app.route("/", makeApp(deps));
  return { app, billed };
}

function fakeDeps(overrides: Partial<BusinessProvisioningDeps> = {}) {
  const accounts = new Map<string, { accountId: string; walletAddress: string | null }>();
  const deployed: string[] = [];
  const linked: { walletAddress: string; accountId: string }[] = [];
  const deps: BusinessProvisioningDeps = {
    findIoAccount: async (email) => accounts.get(email) ?? null,
    createIoAccount: async (email) => {
      const accountId = `acct-${email}`;
      accounts.set(email, { accountId, walletAddress: null });
      return accountId;
    },
    keyFor: (accountId) => provisioningKeyWith(SECRET, accountId),
    isDeployed: async (walletAddress) => deployed.includes(walletAddress),
    buildDeployment: async (owner) => ({ typedData: { owner }, deployment: { address: owner.ownerAddress } }),
    signTypedData: () => ["0xr", "0xs"],
    deployWallet: async (input) => {
      deployed.push(input.ownerAddress);
      return "0xdeploytx";
    },
    linkWallet: async ({ accountId }) => {
      linked.push({ walletAddress: normalizeAddress("STARKNET", provisioningKeyWith(SECRET, accountId).walletAddress), accountId });
    },
    ...overrides,
  };
  return { deps, accounts, deployed, linked };
}

const issue = (app: Hono<AppEnv>, email: string) =>
  app.request("/v1/business/provisioning", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chain: "STARKNET", email }),
  });

describe("POST /v1/business/provisioning", () => {
  test("creates the account and deploys its wallet", async () => {
    const { deps, accounts, deployed, linked } = fakeDeps();
    const res = await issue(makeApp(deps), "ana@example.com");
    expect(res.status).toBe(201);
    const key = provisioningKeyWith(SECRET, "acct-ana@example.com");
    const body = await res.json();
    expect(body).toEqual({ data: { chain: "STARKNET", ready: true } });
    expect(JSON.stringify(body).toLowerCase()).not.toContain(BigInt(key.walletAddress).toString(16));
    expect(accounts.get("ana@example.com")?.accountId).toBe("acct-ana@example.com");
    expect(deployed).toHaveLength(1);
    expect(linked).toEqual([{ walletAddress: normalizeAddress("STARKNET", key.walletAddress), accountId: "acct-ana@example.com" }]);
  });

  test("reuses the wallet the account already has, for one credit", async () => {
    const { deps, accounts, deployed } = fakeDeps();
    accounts.set("ana@example.com", { accountId: "acct-ana", walletAddress: "0xabc" });
    const { app, billed } = billingApp(deps);
    const res = await issue(app, "ana@example.com");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ data: { chain: "STARKNET", ready: true }, reusedExistingWallet: true });
    expect(JSON.stringify(body)).not.toContain("abc");
    expect(deployed).toHaveLength(0);
    expect(billed).toEqual([{ units: 0, credits: 1 }]);
  });

  test("deploys a wallet for an existing account without one", async () => {
    let created = 0;
    const { deps, accounts, linked } = fakeDeps({ createIoAccount: async () => `acct-${++created}` });
    accounts.set("ana@example.com", { accountId: "acct-ana", walletAddress: null });
    const res = await issue(makeApp(deps), "ana@example.com");
    expect(res.status).toBe(201);
    expect(created).toBe(0);
    expect(linked[0]!.accountId).toBe("acct-ana");
  });

  test("finds the account whatever the letter case of the email", async () => {
    const asked: string[] = [];
    const { deps } = fakeDeps({
      findIoAccount: async (email) => {
        asked.push(email);
        return null;
      },
    });
    await issue(makeApp(deps), "Ana@Example.com");
    expect(asked).toEqual(["ana@example.com"]);
  });

  test("a retry after the deploy landed links the same wallet without deploying again", async () => {
    let failLink = true;
    const { deps, deployed, linked } = fakeDeps({
      linkWallet: async ({ accountId }) => {
        if (failLink) {
          failLink = false;
          throw new Error("db down");
        }
        linked.push({ walletAddress: normalizeAddress("STARKNET", provisioningKeyWith(SECRET, accountId).walletAddress), accountId });
      },
    });
    const app = makeApp(deps);
    expect((await issue(app, "ana@example.com")).status).toBe(500);
    const res = await issue(app, "ana@example.com");
    expect(res.status).toBe(201);
    expect(deployed).toHaveLength(1);
    expect(linked).toHaveLength(1);
  });

  test("links nothing when the deploy fails, and keeps one credit for the sent deploy", async () => {
    const { deps, linked } = fakeDeps({
      deployWallet: async () => {
        throw new Error("paymaster down");
      },
    });
    const { app, billed } = billingApp(deps);
    const res = await issue(app, "ana@example.com");
    expect(res.status).toBe(502);
    expect(linked).toHaveLength(0);
    expect(billed).toEqual([{ units: 0, credits: 1 }]);
  });

  test("a failed deployment check deploys nothing, links nothing and names no credits", async () => {
    const { deps, deployed, linked } = fakeDeps({
      isDeployed: async () => {
        throw new Error("rpc unavailable");
      },
    });
    const { app, billed } = billingApp(deps);
    const res = await issue(app, "ana@example.com");
    expect(res.status).toBe(502);
    expect(deployed).toHaveLength(0);
    expect(linked).toHaveLength(0);
    expect(billed).toEqual([{ units: 1, credits: undefined }]);
  });

  test("a deployment that could not be built names no credits", async () => {
    const { deps, deployed } = fakeDeps({
      buildDeployment: async () => {
        throw new Error("sponsor unavailable");
      },
    });
    const { app, billed } = billingApp(deps);
    const res = await issue(app, "ana@example.com");
    expect(res.status).toBe(502);
    expect(deployed).toHaveLength(0);
    expect(billed).toEqual([{ units: 1, credits: undefined }]);
  });

  test("refuses anything that is not an email", async () => {
    const { deps } = fakeDeps();
    expect((await issue(makeApp(deps), "0xabc")).status).toBe(400);
    expect((await issue(makeApp(deps), "not-an-email")).status).toBe(400);
  });
});
