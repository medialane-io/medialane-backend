import { describe, expect, test } from "bun:test";
import { billedCredits } from "../../payments/usage.js";
import { Hono } from "hono";
import { hash, num } from "starknet";
import { getCoordinates } from "@medialane/sdk";
import { ownerConstructorCalldata } from "@medialane/sdk/starknet";
import paymaster, { type AttachWallet } from "./paymaster.js";
import { deploymentCalls } from "../../gas/deployment.js";
import { classifyPaymasterError, executeOwnSponsoredInvoke, redactUrls, type PaymasterClient } from "../../gas/paymaster.js";
import type { SelfPaySigning } from "../../gas/selfPay.js";
import { parseSelfPayDetails, selfPayTransactionHash } from "../../utils/selfPayTransaction.js";
import type { AppEnv } from "../../types/hono.js";
import type { SponsorIntentDeps, SponsorIntentRow } from "../../gas/sponsorIntents.js";
import { WalletAlreadyAttachedError, WalletOwnedElsewhereError, WalletReplacementLimitError } from "../../utils/account.js";
import { GuardianUnavailableError, type Cosign } from "../../utils/guardianCosign.js";
import { guardianKeyWith } from "../../utils/guardianKey.js";
import { toIntentCall } from "../../orchestrator/intent/calls.js";
import { provenForTest } from "../../auth/walletProof.testing.js";
import type { ProveNewWallet } from "./paymaster.js";
import { buildSetFirstGuardianCall } from "@medialane/sdk/starknet";
import { heldForTest } from "../../auth/heldWallet.testing.js";

const SPONSORABLE_CALL = { contractAddress: "0x1", entrypoint: "approve", calldata: ["0x2", "0x3"] };

function outsideCall(c: typeof SPONSORABLE_CALL) {
  return {
    To: c.contractAddress,
    Selector: num.toHex(hash.getSelectorFromName(c.entrypoint)),
    Calldata: c.calldata,
  };
}

function outsideExecutionTypedData(calls: typeof SPONSORABLE_CALL[]) {
  return {
    message: {
      Calls: [...calls.map(outsideCall), { To: "0x0", Selector: "0x0", Calldata: [] }],
    },
  };
}

function sponsoredOutsideExecutionTypedData(calls: typeof SPONSORABLE_CALL[]) {
  return { message: { Calls: calls.map(outsideCall) } };
}

function billing(app: Hono<AppEnv>) {
  const credits: Array<number | undefined> = [];
  const outer = new Hono<AppEnv>();
  outer.use("*", async (c, next) => {
    await next();
    credits.push(billedCredits(c));
  });
  outer.route("/", app);
  return { app: outer, credits };
}

function appWith(
  client: Partial<PaymasterClient>,
  calls: unknown[] = [],
  session: { accountId?: string; attached?: unknown[]; attach?: AttachWallet; prove?: ProveNewWallet } = { accountId: "acct-1" },
) {
  const stub: PaymasterClient = {
    buildTransaction: async (req, opts) => {
      calls.push({ fn: "build", req, opts });
      return { typed_data: { message: "td" }, deployment: { address: "0xdep" } } as never;
    },
    executeTransaction: async (req, opts) => {
      calls.push({ fn: "execute", req, opts });
      return { transaction_hash: "0xtx" } as never;
    },
    ...client,
  };
  const attach: AttachWallet = session.attach ?? (async (input) => { session.attached?.push(input); });
  const prove: ProveNewWallet = session.prove ?? (async (input) => ({ ok: true, wallet: provenForTest(input.wallet) }));
  const app = new Hono<AppEnv>();
  app.route("/", paymaster({
    clientFactory: () => stub,
    guard: (c, next) => {
      if (session.accountId) c.set("sessionAccountId", session.accountId);
      return next();
    },
    attachWallet: attach,
    prove,
  }));
  return app;
}

describe("POST /invoke/build and /invoke/execute", () => {
  test("build returns only the typed data and asks AVNU for sponsored mode", async () => {
    const seen: unknown[] = [];
    const res = await intentApp([signedRow], { buildTransaction: async (req, opts) => { seen.push(opts); return { typed_data: { message: "td" } } as never; } }, [])
      .request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ typedData: { message: "td" } });
    expect((seen[0] as { feeMode: { mode: string } }).feeMode.mode).toBe("sponsored");
  });

  test("execute requires the signature", async () => {
    const res = await intentApp([signedRow], {}, []).request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]) }));
    expect(res.status).toBe(400);
  });

  test("execute accepts typed data with or without the trailing fee call", async () => {
    for (const typedData of [outsideExecutionTypedData([SPONSORABLE_CALL]), sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL])]) {
      const res = await intentApp([signedRow], {}, []).request("/invoke/execute", postJson({ intentIds: ["i1"], typedData, signature: ["0x1"] }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ transactionHash: "0xtx" });
    }
  });
});

describe("POST /deploy/build", () => {
  test("builds a deploy_and_invoke using the Media Wallet class hash", async () => {
    const calls: unknown[] = [];
    const res = await appWith({}, calls).request("/deploy/build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerPubkey: "0x02c1a3f0d5b7e9c8a4d6f2b1e3c5a7098d4f6b2e1c3a5079b8d6f4e2c1a30597", ownerAddress: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7" }),
    });
    expect(res.status).toBe(200);
    const responseBody = (await res.json()) as { typedData: unknown; deployment: unknown; calls: unknown[] };
    expect(responseBody.typedData).toEqual({ message: "td" });
    expect(responseBody.deployment).toEqual({ address: "0xdep" });
    expect(responseBody.calls.length).toBe(1);

    const built = calls[0] as {
      req: { type: string; deployment: { class_hash: string; salt: string; address: string }; invoke: { calls: unknown[] } };
    };
    expect(built.req.type).toBe("deploy_and_invoke");
    expect(built.req.deployment.address).toBe("0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7");
    expect(built.req.deployment.class_hash.startsWith("0x")).toBe(true);
    expect(built.req.deployment.salt).toBe("0x0");

    expect(responseBody.calls).toEqual(built.req.invoke.calls);
  });

  test("honours an explicit salt", async () => {
    const calls: unknown[] = [];
    await appWith({}, calls).request("/deploy/build", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerPubkey: "0x02c1a3f0d5b7e9c8a4d6f2b1e3c5a7098d4f6b2e1c3a5079b8d6f4e2c1a30597", ownerAddress: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", salt: "0x7" }),
    });
    const built = calls[0] as { req: { deployment: { salt: string } } };
    expect(built.req.deployment.salt).toBe("0x7");
  });

  test("requires both the owner pubkey and address", async () => {
    for (const body of [{ ownerAddress: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7" }, { ownerPubkey: "0x02c1a3f0d5b7e9c8a4d6f2b1e3c5a7098d4f6b2e1c3a5079b8d6f4e2c1a30597" }]) {
      const res = await appWith({}).request("/deploy/build", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
  });
});

const MEDIA_WALLET_CLASS = getCoordinates("STARKNET").mediaWalletClassHash!;
const OWNER_PUBKEY = "0x02c1a3f0d5b7e9c8a4d6f2b1e3c5a7098d4f6b2e1c3a5079b8d6f4e2c1a30597";
const OWNER_CALLDATA = ownerConstructorCalldata(OWNER_PUBKEY).map((v) => num.toHex(v));
const DERIVED_ADDRESS = hash.calculateContractAddressFromHash("0x0", MEDIA_WALLET_CLASS, OWNER_CALLDATA, 0);
const PROOF = { nonce: "n1", signature: ["0x1", "0x2"] };
const walletDeployment = (address = DERIVED_ADDRESS) => ({ address, class_hash: MEDIA_WALLET_CLASS, salt: "0x0", calldata: OWNER_CALLDATA, version: 1 });

describe("POST /deploy/execute", () => {
  const OWNER_ADDRESS = DERIVED_ADDRESS;

  test("executes a deploy_and_invoke and returns the transaction hash", async () => {
    const classHash = getCoordinates("STARKNET").mediaWalletClassHash!;
    const res = await appWith({}).request("/deploy/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ownerAddress: OWNER_ADDRESS,
        typedData: outsideExecutionTypedData(deploymentCalls(OWNER_ADDRESS)),
        signature: ["0x1"],
        deployment: { ...walletDeployment(), class_hash: classHash },
        calls: deploymentCalls(OWNER_ADDRESS),
        proof: PROOF,
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ transactionHash: "0xtx" });
  });

  test("requires the deployment payload", async () => {
    const res = await appWith({}).request("/deploy/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerAddress: OWNER_ADDRESS, typedData: { m: 1 }, signature: ["0x1"], calls: [SPONSORABLE_CALL] }),
    });
    expect(res.status).toBe(400);
  });

  test("refuses a deployment of another class without calling AVNU", async () => {
    let executed = false;
    const app = appWith({ executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } });
    const res = await app.request("/deploy/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerAddress: OWNER_ADDRESS, typedData: outsideExecutionTypedData(deploymentCalls(OWNER_ADDRESS)), signature: ["0x1"], deployment: { ...walletDeployment(), class_hash: "0x123" } }),
    });
    expect(res.status).toBe(400);
    expect(executed).toBe(false);
  });

  const deployBody = () => JSON.stringify({
    ownerAddress: OWNER_ADDRESS,
    typedData: outsideExecutionTypedData(deploymentCalls(OWNER_ADDRESS)),
    signature: ["0x1"],
    deployment: walletDeployment(),
    proof: PROOF,
  });
  const post = { method: "POST", headers: { "Content-Type": "application/json" } };

  test("links the wallet to the signed-in account before AVNU creates it", async () => {
    const attached: unknown[] = [];
    let linkedWhenExecuted = -1;
    const app = appWith(
      { executeTransaction: async () => { linkedWhenExecuted = attached.length; return { transaction_hash: "0xtx" } as never; } },
      [],
      { accountId: "acct-1", attached },
    );
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(200);
    expect(attached).toEqual([{ accountId: "acct-1", appId: "MEDIALANE_API", wallet: provenForTest(OWNER_ADDRESS), replace: false }]);
    expect(linkedWhenExecuted).toBe(1);
  });

  const refusedDeploy = async (body: string, prove?: ProveNewWallet) => {
    const attached: unknown[] = [];
    const calls: unknown[] = [];
    const app = appWith({}, calls, { accountId: "acct-1", attached, prove });
    const res = await app.request("/deploy/execute", { ...post, body });
    return { status: res.status, body: (await res.json()) as { code?: string }, attached, calls };
  };

  test("asks for the wallet to be proven with the owner key from the deployment", async () => {
    const asked: unknown[] = [];
    await refusedDeploy(deployBody(), async (input) => {
      asked.push(input);
      return { ok: true, wallet: provenForTest(input.wallet) };
    });
    expect(asked).toEqual([{ chain: "STARKNET", wallet: provenForTest(OWNER_ADDRESS).address, nonce: "n1", signature: ["0x1", "0x2"], newWalletOwnerKey: OWNER_CALLDATA[1] }]);
  });

  test("without a proof nothing is linked or sponsored", async () => {
    for (const proof of [undefined, null, {}, { nonce: "n1" }, { nonce: "n1", signature: [] }, { nonce: 1, signature: ["0x1"] }]) {
      const result = await refusedDeploy(JSON.stringify({ ...JSON.parse(deployBody()), proof }));
      expect(result).toMatchObject({ status: 409, body: { code: "wallet_proof_failed" }, attached: [], calls: [] });
    }
  });

  test("a proof that is not accepted links and sponsors nothing, with an answer that is not retried on the user's funds", async () => {
    const rejected = await refusedDeploy(deployBody(), async () => ({ ok: false, status: 401, body: { error: "invalid_signature" } }));
    expect(rejected).toMatchObject({ status: 409, body: { code: "wallet_proof_failed" }, attached: [], calls: [] });
    const unreadable = await refusedDeploy(deployBody(), async () => ({ ok: false, status: 503, body: { error: "network_unavailable" } }));
    expect(unreadable).toMatchObject({ status: 409, body: { code: "network_unavailable" }, attached: [], calls: [] });
  });

  test("a deployment whose constructor is not a single owner key is refused", async () => {
    const calldata = [...OWNER_CALLDATA, "0x0"];
    const address = hash.calculateContractAddressFromHash("0x0", MEDIA_WALLET_CLASS, calldata, 0);
    const result = await refusedDeploy(JSON.stringify({
      ownerAddress: address,
      typedData: outsideExecutionTypedData(deploymentCalls(address)),
      signature: ["0x1"],
      deployment: { ...walletDeployment(address), calldata },
      proof: PROOF,
    }));
    expect(result).toMatchObject({ status: 400, attached: [], calls: [] });
  });

  test("a wallet that belongs to another account is not sponsored", async () => {
    const calls: unknown[] = [];
    const app = appWith({}, calls, { accountId: "acct-1", attach: async () => { throw new WalletOwnedElsewhereError(); } });
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "wallet_link_failed" });
    expect(calls).toEqual([]);
  });

  test("passes an explicit replace request on to linking the wallet", async () => {
    const attached: unknown[] = [];
    const app = appWith({}, [], { accountId: "acct-1", attached });
    const res = await app.request("/deploy/execute", { ...post, body: JSON.stringify({ ...JSON.parse(deployBody()), replace: true }) });
    expect(res.status).toBe(200);
    expect(attached).toEqual([{ accountId: "acct-1", appId: "MEDIALANE_API", wallet: provenForTest(OWNER_ADDRESS), replace: true }]);
  });

  test("an account over its daily wallet replacements gets 429, and nothing is sponsored", async () => {
    const calls: unknown[] = [];
    const app = appWith({}, calls, { accountId: "acct-1", attach: async () => { throw new WalletReplacementLimitError(); } });
    const res = await app.request("/deploy/execute", { ...post, body: JSON.stringify({ ...JSON.parse(deployBody()), replace: true }) });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Please try again tomorrow", code: "wallet_replacement_limit" });
    expect(calls).toEqual([]);
  });

  test("anything other than true is not a replace request", async () => {
    const attached: unknown[] = [];
    const app = appWith({}, [], { accountId: "acct-1", attached });
    await app.request("/deploy/execute", { ...post, body: JSON.stringify({ ...JSON.parse(deployBody()), replace: "yes" }) });
    expect(attached).toEqual([{ accountId: "acct-1", appId: "MEDIALANE_API", wallet: provenForTest(OWNER_ADDRESS), replace: false }]);
  });

  test("an account that already has a different wallet is refused, and nothing is sponsored", async () => {
    const sent: unknown[] = [];
    const app = appWith(
      { executeTransaction: async () => { sent.push("executed"); return { transaction_hash: "0xtx" } as never; } },
      [],
      { accountId: "acct-1", attach: async () => { throw new WalletAlreadyAttachedError(); } },
    );
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "already_set_up" });
    expect(sent).toEqual([]);
  });

  test("a wallet deploy that may have been sent keeps one credit", async () => {
    const { app, credits } = billing(appWith({ executeTransaction: async () => { throw new Error("socket hang up"); } }));
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(502);
    expect(credits).toEqual([1]);
  });

  test("a wallet deploy the sponsor refused to run names no credits", async () => {
    const { app, credits } = billing(appWith({ executeTransaction: async () => { throw new Error("TRANSACTION_EXECUTION_ERROR"); } }));
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(422);
    expect(credits).toEqual([undefined]);
  });

  test("refuses without calling AVNU when the wallet cannot be linked", async () => {
    let executed = false;
    const app = appWith(
      { executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } },
      [],
      { accountId: "acct-1", attach: async () => { throw new Error("db down"); } },
    );
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(500);
    expect(executed).toBe(false);
  });

  test("refuses an address that does not come from the deployment's key, without linking or calling AVNU", async () => {
    let executed = false;
    const attached: unknown[] = [];
    const other = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
    const app = appWith({ executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } }, [], { accountId: "acct-1", attached });
    const res = await app.request("/deploy/execute", {
      ...post,
      body: JSON.stringify({ ownerAddress: other, typedData: outsideExecutionTypedData(deploymentCalls(other)), signature: ["0x1"], deployment: walletDeployment(other) }),
    });
    expect(res.status).toBe(400);
    expect(executed).toBe(false);
    expect(attached).toEqual([]);
  });

  test("refuses a caller with no account session without calling AVNU", async () => {
    let executed = false;
    const attached: unknown[] = [];
    const app = appWith({ executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } }, [], { attached });
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(401);
    expect(executed).toBe(false);
    expect(attached).toEqual([]);
  });

  test("keeps the link when AVNU refuses, so a retry creates the same wallet", async () => {
    const attached: unknown[] = [];
    const app = appWith({ executeTransaction: async () => { throw new Error("TRANSACTION_EXECUTION_ERROR"); } }, [], { accountId: "acct-1", attached });
    const res = await app.request("/deploy/execute", { ...post, body: deployBody() });
    expect(res.status).toBe(422);
    expect(attached).toEqual([{ accountId: "acct-1", appId: "MEDIALANE_API", wallet: provenForTest(OWNER_ADDRESS), replace: false }]);
  });

  test("refuses a signature for other calls without calling AVNU", async () => {
    let executed = false;
    const classHash = getCoordinates("STARKNET").mediaWalletClassHash!;
    const app = appWith({ executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } });
    const res = await app.request("/deploy/execute", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ownerAddress: OWNER_ADDRESS, typedData: outsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"], deployment: { address: OWNER_ADDRESS, class_hash: classHash } }),
    });
    expect(res.status).toBe(400);
    expect(executed).toBe(false);
  });
});

describe("upstream failures", () => {
  test("a paymaster error becomes a 503, not an unhandled throw", async () => {
    const res = await intentApp([signedRow], { buildTransaction: async () => { throw new Error("paymaster down"); } }, [])
      .request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(503);
  });
});

describe("sponsored calls are never refused for volume", () => {
  test("a wallet's 61st sponsored build in a minute still reaches the paymaster", async () => {
    let built = 0;
    const app = intentApp([signedRow], { buildTransaction: async () => { built += 1; return { typed_data: { message: "td" } } as never; } }, []);
    for (let i = 0; i < 61; i++) {
      const res = await app.request("/invoke/build", postJson({ intentIds: ["i1"] }));
      expect(res.status).toBe(200);
    }
    expect(built).toBe(61);
  });
});

describe("every sponsorship failure says why it failed", () => {
  test("a malformed intent list is invalid_request", async () => {
    const res = await intentApp([signedRow], {}, []).request("/invoke/build", postJson({ intentIds: "i1" }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code?: string }).code).toBe("invalid_request");
  });

  test("a paymaster outage is network_unavailable, so nobody is asked to pay or check a balance", async () => {
    const nodeDown = 'RPC: paymaster_buildTransaction 156: An error occurred (TRANSACTION_EXECUTION_ERROR): {"execution_error":"execution error internal error error sending request for url (https://starknet.juno.avnu.fi/v0_10)"}';
    for (const reason of ["fetch failed", nodeDown]) {
      const res = await intentApp([signedRow], { buildTransaction: async () => { throw new Error(reason); } }, [])
        .request("/invoke/build", postJson({ intentIds: ["i1"] }));
      expect(res.status).toBe(503);
      const body = (await res.json()) as { code?: string; error: string };
      expect(body.code).toBe("network_unavailable");
      expect(body.error).toBe("This is a problem on our side. Nothing was sent. Please try again in a few minutes.");
    }
  }, 10_000);
});

const WALLET = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function intentApp(rows: SponsorIntentRow[], client: Partial<PaymasterClient>, log: string[], wallet: string | null = WALLET, cosign?: Cosign) {
  const stub: PaymasterClient = {
    buildTransaction: async () => ({ typed_data: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]) }) as never,
    executeTransaction: async () => ({ transaction_hash: "0xtx" }) as never,
    ...client,
  };
  const intentDeps: SponsorIntentDeps = {
    load: async (ids) => rows.filter((r) => ids.includes(r.id)),
    claim: async (ids) => { log.push(`claim:${ids}`); return true; },
    release: async (ids) => { log.push(`release:${ids}`); },
    record: async (ids, tx) => { log.push(`record:${ids}:${tx}`); },
    known: async (addresses) => new Set(addresses.filter((a) => BigInt(a) === BigInt(SPONSORABLE_CALL.contractAddress))),
    now: () => new Date(),
  };
  const app = new Hono<AppEnv>();
  app.use("*", async (c, next) => {
    c.set("account", { id: "app", status: "ACTIVE" } as never);
    if (wallet) {
      c.set("sponsorWallet", wallet);
      c.set("sponsorHolder", heldForTest(wallet));
    }
    await next();
  });
  app.route("/", paymaster({ clientFactory: () => stub, guard: (_c, next) => next(), intentDeps, cosign }));
  return app;
}

const signedRow: SponsorIntentRow = {
  id: "i1", type: "MINT", accountId: "app", requester: WALLET, status: "SIGNED", expiresAt: new Date(Date.now() + 60_000), calls: [SPONSORABLE_CALL],
};
const postJson = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

describe("work that was sent is charged even when the response is an error", () => {
  test("an invoke that may have been sent keeps one credit and its intents", async () => {
    const log: string[] = [];
    const { app, credits } = billing(intentApp([signedRow], { executeTransaction: async () => { throw new Error("socket hang up"); } }, log));
    const res = await app.request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(502);
    expect(((await res.json()) as { code?: string }).code).toBe("may_have_broadcast");
    expect(credits).toEqual([1]);
    expect(log.some((l) => l.startsWith("release:"))).toBe(false);
  });

  test("an invoke the sponsor refused to run names no credits", async () => {
    const { app, credits } = billing(intentApp([signedRow], { executeTransaction: async () => { throw new Error("TRANSACTION_EXECUTION_ERROR"); } }, []));
    const res = await app.request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(422);
    expect(credits).toEqual([undefined]);
  });
});

describe("a wallet with a guardian", () => {
  const executedWith = (cosign?: Cosign) => {
    const seen: unknown[] = [];
    const app = intentApp([signedRow], { executeTransaction: async (req) => { seen.push((req as { invoke: { signature: string[] } }).invoke.signature); return { transaction_hash: "0xtx" } as never; } }, [], WALLET, cosign);
    return { app, seen };
  };
  const body = { intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1", "0x2"] };

  test("the sponsor runs the co-signed signature, built from the same wallet and typed data", async () => {
    const asked: unknown[] = [];
    const { app, seen } = executedWith(async (holder, typedData, signature) => { asked.push({ wallet: holder.address, typedData, signature }); return [...signature, "0x3", "0x4"]; });
    expect((await app.request("/invoke/execute", postJson(body))).status).toBe(200);
    expect(seen).toEqual([["0x1", "0x2", "0x3", "0x4"]]);
    expect(asked).toEqual([{ wallet: WALLET, typedData: body.typedData, signature: ["0x1", "0x2"] }]);
  });

  test("a guardian that cannot be read refuses before claiming and never calls the sponsor", async () => {
    const log: string[] = [];
    let executed = false;
    const app = intentApp([signedRow], { executeTransaction: async () => { executed = true; return { transaction_hash: "0xtx" } as never; } }, log, WALLET, async () => { throw new GuardianUnavailableError(); });
    const res = await app.request("/invoke/execute", postJson(body));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The network can't be reached right now. Please try again in a moment.", code: "network_unavailable" });
    expect(log).toEqual([]);
    expect(executed).toBe(false);
  });

  test("a wallet without one runs exactly the signature the client sent", async () => {
    const { app, seen } = executedWith(async (_wallet, _typedData, signature) => signature);
    expect((await app.request("/invoke/execute", postJson(body))).status).toBe(200);
    expect(seen).toEqual([["0x1", "0x2"]]);
  });
});

describe("intent sponsorship", () => {
  test("build sponsors the stored calls for the caller's wallet", async () => {
    const seen: unknown[] = [];
    const res = await intentApp([signedRow], { buildTransaction: async (req) => { seen.push(req); return { typed_data: { t: 1 } } as never; } }, [])
      .request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(200);
    expect(seen).toEqual([{ type: "invoke", invoke: { userAddress: WALLET, calls: [SPONSORABLE_CALL] } }]);
  });

  test("execute refuses typed data for other calls and never calls AVNU", async () => {
    let executed = false;
    const res = await intentApp([signedRow], { executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } }, [])
      .request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([{ ...SPONSORABLE_CALL, entrypoint: "transfer" }]), signature: ["0x1"] }));
    expect(res.status).toBe(400);
    expect(executed).toBe(false);
  });

  test("execute claims, sponsors and records the intents", async () => {
    const log: string[] = [];
    const res = await intentApp([signedRow], {}, log)
      .request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(200);
    expect(log).toEqual(["claim:i1", "record:i1:0xtx"]);
  });

  test("a failed execute puts the intents back", async () => {
    const log: string[] = [];
    const res = await intentApp([signedRow], { executeTransaction: async () => { throw new Error("TRANSACTION_EXECUTION_ERROR"); } }, log)
      .request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(422);
    expect(log).toEqual(["claim:i1", "release:i1"]);
  });

  test("an execute that may have broadcast keeps the intents claimed", async () => {
    const log: string[] = [];
    const res = await intentApp([signedRow], { executeTransaction: async () => { throw new Error("socket hang up"); } }, log)
      .request("/invoke/execute", postJson({ intentIds: ["i1"], typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(502);
    expect(log).toEqual(["claim:i1"]);
  });

  test("an intent of another app is refused", async () => {
    const res = await intentApp([{ ...signedRow, accountId: "other" }], {}, []).request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(403);
  });

  test("an intent of another wallet is refused", async () => {
    const res = await intentApp([{ ...signedRow, requester: "0x0fedcba9876543210fedcba9876543210fedcba9876543210fedcba987654321" }], {}, [])
      .request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(403);
  });

  test("a call to an unknown contract gets sponsor_unavailable so the client falls back to paying", async () => {
    const res = await intentApp([{ ...signedRow, calls: [{ ...SPONSORABLE_CALL, contractAddress: "0x666" }] }], {}, [])
      .request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("sponsor_unavailable");
  });

  test("an account with no wallet can't be sponsored", async () => {
    const res = await intentApp([signedRow], {}, [], null).request("/invoke/build", postJson({ intentIds: ["i1"] }));
    expect(res.status).toBe(403);
  });
});

describe("raw calls are no longer sponsored", () => {
  test("a raw-calls build gets sponsor_unavailable so old clients fall back to paying", async () => {
    const res = await intentApp([], {}, []).request("/invoke/build", postJson({ userAddress: WALLET, calls: [SPONSORABLE_CALL] }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Sponsorship needs intents", code: "sponsor_unavailable" });
  });

  test("a raw-calls execute gets sponsor_unavailable and never reaches AVNU", async () => {
    let executed = false;
    const res = await intentApp([], { executeTransaction: async () => { executed = true; return { transaction_hash: "0x1" } as never; } }, [])
      .request("/invoke/execute", postJson({ userAddress: WALLET, typedData: sponsoredOutsideExecutionTypedData([SPONSORABLE_CALL]), signature: ["0x1"] }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("sponsor_unavailable");
    expect(executed).toBe(false);
  });
});

describe("failure details sent to clients", () => {
  test("links are replaced", () => {
    expect(redactUrls("failed at https://rpc.example/v3/abc123?k=1, retry")).toBe("failed at [url] retry");
  });

  test("a paymaster failure's detail carries no link", () => {
    const { detail } = classifyPaymasterError(new Error("x https://p.example/key/abc"));
    expect(detail).toContain("[url]");
    expect(detail).not.toContain("abc");
  });
});

describe("deploymentCalls", () => {
  const OWNER_ADDRESS = DERIVED_ADDRESS;
  const secret = "s".repeat(32);

  test("sets the server guardian on the new wallet when a guardian secret is configured", () => {
    const guardian = guardianKeyWith(secret, OWNER_ADDRESS).publicKey;
    expect(deploymentCalls(OWNER_ADDRESS, secret)).toEqual([toIntentCall(buildSetFirstGuardianCall(OWNER_ADDRESS, guardian))]);
  });

  test("is a zero-value transfer when no guardian secret is configured", () => {
    const calls = deploymentCalls(OWNER_ADDRESS, "");
    expect(calls).toHaveLength(1);
    expect(calls[0].entrypoint).toBe("transfer");
  });
});

describe("executeOwnSponsoredInvoke", () => {
  test("sends the signature the signer resolves to", async () => {
    const sent: unknown[] = [];
    const client = {
      buildTransaction: async () => ({ typed_data: { message: "td" } }),
      executeTransaction: async (tx: { invoke: { signature: unknown } }) => {
        sent.push(tx.invoke.signature);
        return { transaction_hash: "0xabc" };
      },
    } as unknown as PaymasterClient;
    const txHash = await executeOwnSponsoredInvoke(
      { userAddress: "0x1", calls: [SPONSORABLE_CALL], sign: async () => ["0x1", "0x0", "0x5", "0x6", "0x7"] },
      () => client,
    );
    expect(txHash).toBe("0xabc");
    expect(sent).toEqual([["0x1", "0x0", "0x5", "0x6", "0x7"]]);
  });
});

describe("POST /invoke/cosign signs a transaction the wallet pays for itself", () => {
  const fees = {
    nonce: "0x5",
    tip: "0x7",
    resourceBounds: {
      l1_gas: { max_amount: "0x0", max_price_per_unit: "0x64" },
      l2_gas: { max_amount: "0x3e8", max_price_per_unit: "0xc8" },
      l1_data_gas: { max_amount: "0x12c", max_price_per_unit: "0x190" },
    },
  };
  const body = { intentIds: ["i1"], ...fees, signature: ["0x1", "0x2"] };
  const hashFor = (calls: typeof SPONSORABLE_CALL[]) => selfPayTransactionHash(WALLET, calls, parseSelfPayDetails(fees)!);

  function selfPayApp(rows: SponsorIntentRow[], log: string[], over: Partial<SelfPaySigning> = {}, wallet: string | null = WALLET, claimable = true) {
    const seen: { signed: unknown[]; verified: unknown[] } = { signed: [], verified: [] };
    const avnu = () => { throw new Error("the sponsor must not be used"); };
    const deps: SponsorIntentDeps = {
      load: async (ids) => rows.filter((r) => ids.includes(r.id)),
      claim: async (ids) => { if (claimable) log.push(`claim:${ids}`); return claimable; },
      release: async (ids) => { log.push(`release:${ids}`); },
      record: async (ids, tx) => { log.push(`record:${ids}:${tx}`); },
      known: async () => new Set(),
      now: () => new Date(),
    };
    const signing: SelfPaySigning = {
      cosign: async (holder, transactionHash, signature) => { seen.signed.push({ address: holder.address, transactionHash, signature }); return [...signature, "0x3", "0x4"]; },
      verify: async (address, transactionHash, signature) => { seen.verified.push({ address, transactionHash, signature }); return { ok: true }; },
      ...over,
    };
    const app = new Hono<AppEnv>();
    app.use("*", async (c, next) => {
      c.set("account", { id: "app", status: "ACTIVE" } as never);
      if (wallet) {
        c.set("sponsorWallet", wallet);
        c.set("sponsorHolder", heldForTest(wallet));
      }
      await next();
    });
    app.route("/", paymaster({ clientFactory: avnu, guard: (_c, next) => next(), intentDeps: deps, selfPay: signing }));
    return { app, seen };
  }
  const post = (app: Hono<AppEnv>, payload: unknown = body) => app.request("/invoke/cosign", postJson(payload));

  test("returns the co-signed signature for the hash rebuilt from the intents, and records it", async () => {
    const log: string[] = [];
    const { app, seen } = selfPayApp([signedRow], log);
    const res = await post(app);
    const expected = hashFor([SPONSORABLE_CALL]);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signature: ["0x1", "0x2", "0x3", "0x4"], transactionHash: expected });
    expect(seen.signed).toEqual([{ address: WALLET, transactionHash: expected, signature: ["0x1", "0x2"] }]);
    expect(seen.verified).toEqual([{ address: WALLET, transactionHash: expected, signature: ["0x1", "0x2", "0x3", "0x4"] }]);
    expect(log).toEqual(["claim:i1", `record:i1:${expected}`]);
  });

  test("calls to a contract that cannot be sponsored are still signed", async () => {
    const row = { ...signedRow, calls: [{ ...SPONSORABLE_CALL, contractAddress: "0x666" }] };
    expect((await post(selfPayApp([row], []).app)).status).toBe(200);
  });

  test("a signature the wallet contract rejects is refused and nothing is claimed", async () => {
    const log: string[] = [];
    const res = await post(selfPayApp([signedRow], log, { verify: async () => ({ ok: false, reason: "invalid" }) }).app);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That signature is not for these actions", code: "invalid_request" });
    expect(log).toEqual([]);
  });

  test("a wallet that is not on chain is refused as not deployed", async () => {
    const res = await post(selfPayApp([signedRow], [], { verify: async () => ({ ok: false, reason: "not_deployed" }) }).app);
    expect(res.status).toBe(422);
    expect(((await res.json()) as { code: string }).code).toBe("account_not_deployed");
  });

  test("an unreadable guardian or chain refuses before claiming", async () => {
    for (const over of [
      { cosign: async () => { throw new GuardianUnavailableError(); } },
      { verify: async () => { throw new Error("rpc down"); } },
    ]) {
      const log: string[] = [];
      const res = await post(selfPayApp([signedRow], log, over).app);
      expect(res.status).toBe(503);
      expect(((await res.json()) as { code: string }).code).toBe("network_unavailable");
      expect(log).toEqual([]);
    }
  });

  test("another account's, another wallet's, expired and used intents are not signed", async () => {
    for (const row of [
      { ...signedRow, accountId: "other" },
      { ...signedRow, requester: "0x0fedcba9876543210fedcba9876543210fedcba9876543210fedcba987654321" },
      { ...signedRow, expiresAt: new Date(0) },
      { ...signedRow, status: "SUBMITTED" },
    ]) {
      const { app, seen } = selfPayApp([row], []);
      expect((await post(app)).status).toBe(403);
      expect(seen.signed).toEqual([]);
    }
  });

  test("an account with no wallet gets no signature", async () => {
    expect((await post(selfPayApp([signedRow], [], {}, null).app)).status).toBe(403);
  });

  test("intents claimed in the meantime get no signature back", async () => {
    const res = await post(selfPayApp([signedRow], [], {}, WALLET, false).app);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { signature?: string[] }).signature).toBeUndefined();
  });

  test("a request without intents, fee limits or a two-part signature is refused", async () => {
    const { app, seen } = selfPayApp([signedRow], []);
    for (const payload of [{ ...body, intentIds: undefined }, { ...body, nonce: undefined }, { ...body, signature: ["0x1"] }, { ...body, signature: ["0x1", "x"] }]) {
      const res = await post(app, payload);
      expect(res.status).toBe(400);
    }
    expect(seen.signed).toEqual([]);
  });
});
