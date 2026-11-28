import { Hono, type Context, type MiddlewareHandler } from "hono";
import { requireSession } from "../middleware/sessionGuard.js";
import { composeIntentCalls, prismaSponsorIntentDeps, type SponsorIntentDeps } from "./sponsorIntents.js";
import { CallData, PaymasterRpc, uint256, type Call } from "starknet";
import { getTokenBySymbol, getCoordinates } from "@medialane/sdk";
import { buildSetFirstGuardianCall, deploymentIsMediaWallet, ownerConstructorCalldata, sameFelt, typedDataMatchesCalls, type SponsorshipFailureCode } from "@medialane/sdk/starknet";
import { consumeSiwsProof, type ProvenWallet, type SiwsProofInput, type SiwsProofResult } from "../../auth/walletProof.js";
import { env } from "../../config/env.js";
import { guardianPubkeyWith } from "../../utils/guardianKey.js";
import { toIntentCall } from "../../orchestrator/intent/calls.js";
import { createLogger } from "../../utils/logger.js";
import { attachDeployedWallet, WalletAlreadyAttachedError, WalletOwnedElsewhereError, WalletReplacementLimitError } from "../../utils/account.js";
import { GuardianUnavailableError, productionCosign, productionCosignHash, type Cosign } from "../../utils/guardianCosign.js";
import { parseSelfPayDetails, selfPayTransactionHash, walletAccepts } from "../../utils/selfPayTransaction.js";
import type { VerifyResult } from "../../auth/verify.js";
import { callRpc, normalizeAddress } from "../../utils/starknet.js";
import { callerApp } from "../../utils/caller.js";
import { bill } from "../../payments/usage.js";
import type { HeldWallet } from "../../auth/heldWallet.js";
import type { AppEnv } from "../../types/hono.js";

const log = createLogger("routes:paymaster");

const AVNU_PAYMASTER_URL = "https://starknet.paymaster.avnu.fi";
const REPLACEMENT_LIMIT = { error: "Please try again tomorrow", code: "wallet_replacement_limit" } as const;
const SPONSORED = { version: "0x1", feeMode: { mode: "sponsored" } } as const;
const INTENTS_REQUIRED = { error: "Sponsorship needs intents", code: "sponsor_unavailable" } as const;

const NETWORK_UNAVAILABLE = { error: "The network can't be reached right now. Please try again in a moment.", code: "network_unavailable" } as const;
const WRONG_SIGNATURE = { error: "That signature is not for these actions", code: "invalid_request" } as const;
const ALREADY_SENT = { error: "These actions are already on their way", code: "invalid_request" } as const;
const SIGNATURE_PART = /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/;

export interface SelfPaySigning {
  cosign(holder: HeldWallet, transactionHash: string, ownerSignature: string[]): Promise<string[]>;
  verify(wallet: string, transactionHash: string, signature: string[]): Promise<VerifyResult>;
}

const productionSelfPaySigning: SelfPaySigning = {
  cosign: productionCosignHash,
  verify: (wallet, transactionHash, signature) =>
    walletAccepts((request) => callRpc((provider) => provider.callContract(request)), wallet, transactionHash, signature),
};

export interface PaymasterClient {
  buildTransaction(req: unknown, opts: unknown): Promise<unknown>;
  executeTransaction(req: unknown, opts: unknown): Promise<unknown>;
}

export type AttachWallet = (input: { accountId: string; appId: string; wallet: ProvenWallet; replace: boolean }) => Promise<void>;

export type ProveNewWallet = (input: SiwsProofInput) => Promise<SiwsProofResult>;

function parseProof(value: unknown): { nonce: string; signature: string[] } | null {
  const proof = value as { nonce?: unknown; signature?: unknown } | null | undefined;
  const signature = proof?.signature;
  if (typeof proof?.nonce !== "string" || !Array.isArray(signature) || signature.length === 0) return null;
  return signature.every((part) => typeof part === "string") ? { nonce: proof.nonce, signature: signature as string[] } : null;
}

function singleOwnerKey(deployment: unknown): string | null {
  const calldata = (deployment as { calldata: string[] }).calldata;
  const key = calldata[1];
  if (!key || calldata.length !== 3) return null;
  return ownerConstructorCalldata(key).every((value, i) => sameFelt(value, calldata[i])) ? key : null;
}

const SIGN_IN_TO_DEPLOY = { error: "Sign in to create your wallet", code: "invalid_request_auth" } as const;
const ALREADY_SET_UP = { error: "Your account is already set up.", code: "already_set_up" } as const;
const WALLET_NOT_LINKED = { error: "We couldn't set up your wallet. Please try again.", code: "wallet_link_failed" } as const;
const WALLET_NOT_PROVEN = { error: WALLET_NOT_LINKED.error, code: "wallet_proof_failed" } as const;

export function defaultClient(): PaymasterClient {
  const apiKey = process.env.AVNU_PAYMASTER_API_KEY;
  if (!apiKey) throw new Error("AVNU_PAYMASTER_API_KEY is not set");
  return new PaymasterRpc({
    nodeUrl: AVNU_PAYMASTER_URL,
    headers: { "x-paymaster-api-key": apiKey },
  }) as unknown as PaymasterClient;
}

export interface PaymasterErrorResult {
  status: 422 | 502 | 503;
  message: string;
  code: SponsorshipFailureCode;
  detail: string;
}

export function redactUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/g, "[url]");
}

export function classifyPaymasterError(err: unknown, stage: "build" | "execute" = "build"): PaymasterErrorResult {
  const text =
    err instanceof Error
      ? `${err.message}`
      : typeof err === "object" && err !== null
        ? JSON.stringify(err)
        : String(err ?? "");
  const detail = redactUrls(text).slice(0, 1500);

  if (text.includes("AVNU_PAYMASTER_API_KEY")) {
    return { status: 503, message: "Gas sponsorship is not configured", code: "sponsor_unavailable", detail };
  }

  if (text.includes("ENTRYPOINT_NOT_FOUND")) {
    return {
      status: 422,
      message: "The account is not deployed yet, so it cannot sign a sponsored transaction",
      code: "account_not_deployed",
      detail,
    };
  }

  if (text.includes("TRANSACTION_EXECUTION_ERROR") || text.includes("execution_error")) {
    if (/insufficient balance|u256_sub overflow/i.test(text)) {
      return { status: 422, message: "The account balance does not cover this transaction", code: "insufficient_balance", detail };
    }
    return { status: 422, message: "The transaction could not be executed as submitted", code: "not_executable", detail };
  }

  if (stage === "execute") {
    return { status: 502, message: "The sponsored transaction may have been submitted. Check your activity before trying again.", code: "may_have_broadcast", detail };
  }
  return { status: 502, message: "Gas sponsorship is temporarily unavailable", code: "sponsor_unavailable", detail };
}

function txHashOf(result: unknown): string {
  return (result as { transaction_hash: string }).transaction_hash;
}

export async function executeSponsoredDeploy(
  input: { ownerAddress: string; typedData: unknown; signature: string[]; deployment: unknown },
  clientFactory: () => PaymasterClient = defaultClient,
): Promise<string> {
  const result = await clientFactory().executeTransaction(
    {
      type: "deploy_and_invoke",
      deployment: input.deployment,
      invoke: {
        userAddress: input.ownerAddress,
        typedData: input.typedData,
        signature: input.signature,
      },
    },
    SPONSORED,
  );
  return txHashOf(result);
}

export async function executeOwnSponsoredInvoke(
  input: { userAddress: string; calls: Call[]; sign: (typedData: unknown) => string[] | Promise<string[]> },
  clientFactory: () => PaymasterClient = defaultClient,
): Promise<string> {
  const client = clientFactory();
  const prepared = (await client.buildTransaction(
    { type: "invoke", invoke: { userAddress: input.userAddress, calls: input.calls } },
    SPONSORED,
  )) as { typed_data: unknown };
  const result = await client.executeTransaction(
    {
      type: "invoke",
      invoke: { userAddress: input.userAddress, typedData: prepared.typed_data, signature: await input.sign(prepared.typed_data) },
    },
    SPONSORED,
  );
  return txHashOf(result);
}

export interface SponsoredInvokeDeps {
  clientFactory: () => PaymasterClient;
}

export type SponsoredOutcome =
  | { status: 200; body: Record<string, unknown> }
  | { status: 400 | 422 | 502 | 503; body: { error: string; code: SponsorshipFailureCode; detail?: string } };

export async function buildSponsoredInvoke(
  deps: SponsoredInvokeDeps,
  body: { userAddress?: string; calls?: unknown[] },
): Promise<SponsoredOutcome> {
  if (!body.userAddress || !body.calls?.length) {
    return { status: 400, body: { error: "userAddress and a non-empty calls array are required", code: "invalid_request" } };
  }
  try {
    const prepared = (await deps.clientFactory().buildTransaction(
      { type: "invoke", invoke: { userAddress: body.userAddress, calls: body.calls } },
      SPONSORED,
    )) as { typed_data: unknown };
    return { status: 200, body: { typedData: prepared.typed_data } };
  } catch (err) {
    const failure = classifyPaymasterError(err);
    log.warn({ err, status: failure.status }, "sponsored invoke build failed");
    return { status: failure.status, body: { error: failure.message, code: failure.code, detail: failure.detail } };
  }
}

export async function executeSponsoredInvoke(
  deps: SponsoredInvokeDeps,
  body: { userAddress?: string; typedData?: unknown; signature?: string[] },
): Promise<SponsoredOutcome> {
  if (!body.userAddress || !body.typedData || !body.signature) {
    return { status: 400, body: { error: "userAddress, typedData and signature are required", code: "invalid_request" } };
  }
  try {
    const result = await deps.clientFactory().executeTransaction(
      {
        type: "invoke",
        invoke: { userAddress: body.userAddress, typedData: body.typedData, signature: body.signature },
      },
      SPONSORED,
    );
    return { status: 200, body: { transactionHash: txHashOf(result) } };
  } catch (err) {
    const failure = classifyPaymasterError(err, "execute");
    log.warn({ err, status: failure.status }, "sponsored invoke execute failed");
    return { status: failure.status, body: { error: failure.message, code: failure.code, detail: failure.detail } };
  }
}

export type DeploymentBuildOutcome =
  | { status: 200; body: { typedData: unknown; deployment: unknown; calls: unknown[] } }
  | { status: 500 | 502 | 503 | 400 | 422; body: { error: string; code: string; detail?: string } };

export function deploymentCalls(ownerAddress: string, guardianSecret: string = env.GUARDIAN_SECRET) {
  const guardian = guardianPubkeyWith(guardianSecret, ownerAddress);
  if (guardian) return [toIntentCall(buildSetFirstGuardianCall(ownerAddress, guardian))];
  const strk = getTokenBySymbol("STRK");
  if (!strk) throw new Error("STRK token not found in registry");
  return [{ contractAddress: strk.address, entrypoint: "transfer", calldata: CallData.compile([ownerAddress, uint256.bnToUint256(0)]) as string[] }];
}

export async function buildDeployment(
  deps: { clientFactory: () => PaymasterClient },
  body: { ownerPubkey: string; ownerAddress: string; salt?: string },
): Promise<DeploymentBuildOutcome> {
  const strk = getTokenBySymbol("STRK");
  if (!strk) return { status: 500, body: { error: "STRK token not found in registry", code: "sponsor_unavailable" } };

  const classHash = getCoordinates("STARKNET").mediaWalletClassHash;
  if (!classHash) {
    return { status: 500, body: { error: "Media Wallet class hash is not configured", code: "sponsor_unavailable" } };
  }

  const calls = deploymentCalls(body.ownerAddress);

  try {
    const prepared = (await deps.clientFactory().buildTransaction(
      {
        type: "deploy_and_invoke",
        deployment: {
          address: body.ownerAddress,
          class_hash: classHash,
          salt: body.salt ?? "0x0",
          calldata: ownerConstructorCalldata(body.ownerPubkey),
          version: 1,
        },
        invoke: {
          userAddress: body.ownerAddress,
          calls,
        },
      },
      SPONSORED,
    )) as { typed_data: unknown; deployment: unknown };

    return { status: 200, body: { typedData: prepared.typed_data, deployment: prepared.deployment, calls } };
  } catch (err) {
    const failure = classifyPaymasterError(err);
    log.warn({ err, status: failure.status }, "sponsored deploy build failed");
    return { status: failure.status, body: { error: failure.message, code: failure.code, detail: failure.detail } };
  }
}

export interface PaymasterDeps {
  clientFactory: () => PaymasterClient;
  guard: MiddlewareHandler<AppEnv>;
  intentDeps: SponsorIntentDeps;
  attachWallet: AttachWallet;
  cosign: Cosign;
  selfPay: SelfPaySigning;
  prove: ProveNewWallet;
}

export default function paymaster({
  clientFactory = defaultClient,
  guard = requireSession,
  intentDeps = prismaSponsorIntentDeps,
  attachWallet = attachDeployedWallet,
  cosign = productionCosign,
  selfPay = productionSelfPaySigning,
  prove = consumeSiwsProof,
}: Partial<PaymasterDeps> = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("*", guard);

  const composeFor = async (c: Context<AppEnv>, intentIds: unknown, payer: "sponsor" | "wallet" = "sponsor") => {
    const wallet = c.get("sponsorWallet");
    if (!wallet) return { ok: false as const, status: 403 as const, error: "This account has no wallet to sponsor" };
    if (!Array.isArray(intentIds) || !intentIds.every((i) => typeof i === "string")) {
      return { ok: false as const, status: 400 as const, error: "intentIds must be a list of ids" };
    }
    const composed = await composeIntentCalls(intentIds, { accountId: c.get("account").id, wallet }, intentDeps, payer);
    if (!composed.ok && composed.unavailable) return { ok: false as const, status: 400 as const, error: composed.error, code: "sponsor_unavailable" as const };
    if (!composed.ok) return { ok: false as const, status: 403 as const, error: composed.error };
    return { ok: true as const, wallet, holder: c.get("sponsorHolder"), calls: composed.calls, ids: intentIds as string[] };
  };

  app.post("/invoke/build", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { intentIds?: unknown } | null;
    if (body?.intentIds === undefined) return c.json(INTENTS_REQUIRED, 400);
    const composed = await composeFor(c, body.intentIds);
    if (!composed.ok) return c.json({ error: composed.error, code: "code" in composed ? composed.code : "invalid_request" }, composed.status);
    const outcome = await buildSponsoredInvoke({ clientFactory }, { userAddress: composed.wallet, calls: composed.calls });
    if (outcome.status !== 200) log.warn({ requestId: c.get("requestId"), status: outcome.status, ...outcome.body }, "sponsored invoke build refused");
    return c.json(outcome.body, outcome.status);
  });

  app.post("/invoke/execute", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { intentIds?: unknown; typedData?: unknown; signature?: string[] }
      | null;
    if (body?.intentIds === undefined) return c.json(INTENTS_REQUIRED, 400);
    const composed = await composeFor(c, body.intentIds);
    if (!composed.ok) return c.json({ error: composed.error, code: "code" in composed ? composed.code : "invalid_request" }, composed.status);
    if (!body.signature || !typedDataMatchesCalls(body.typedData, composed.calls)) {
      return c.json(WRONG_SIGNATURE, 400);
    }
    let signature: string[];
    try {
      signature = composed.holder ? await cosign(composed.holder, body.typedData, body.signature) : body.signature;
    } catch (err) {
      if (!(err instanceof GuardianUnavailableError)) throw err;
      log.warn({ requestId: c.get("requestId") }, "sponsored invoke execute refused: guardian could not be read");
      return c.json(NETWORK_UNAVAILABLE, 503);
    }
    if (!(await intentDeps.claim(composed.ids))) {
      return c.json(ALREADY_SENT, 409);
    }
    const outcome = await executeSponsoredInvoke({ clientFactory }, { userAddress: composed.wallet, typedData: body.typedData, signature });
    if (outcome.status !== 200) {
      log.warn({ requestId: c.get("requestId"), status: outcome.status, ...outcome.body }, "sponsored invoke execute refused");
      if (outcome.body.code === "may_have_broadcast") bill(c, 0, 1);
      else await intentDeps.release(composed.ids);
      return c.json(outcome.body, outcome.status);
    }
    await intentDeps.record(composed.ids, String(outcome.body.transactionHash));
    return c.json(outcome.body);
  });

  app.post("/invoke/cosign", async (c) => {
    const body = (await c.req.json().catch(() => null)) as { intentIds?: unknown; signature?: unknown } | null;
    const composed = await composeFor(c, body?.intentIds, "wallet");
    if (!composed.ok) return c.json({ error: composed.error, code: "invalid_request" }, composed.status);
    const details = parseSelfPayDetails(body);
    const ownerSignature = body?.signature;
    if (!details || !Array.isArray(ownerSignature) || ownerSignature.length !== 2 || !ownerSignature.every((part) => typeof part === "string" && SIGNATURE_PART.test(part))) {
      return c.json({ error: "nonce, tip, resourceBounds and signature are required", code: "invalid_request" }, 400);
    }
    const transactionHash = selfPayTransactionHash(composed.wallet, composed.calls, details);
    let signature: string[];
    let proof: VerifyResult;
    try {
      signature = composed.holder ? await selfPay.cosign(composed.holder, transactionHash, ownerSignature as string[]) : (ownerSignature as string[]);
      proof = await selfPay.verify(composed.wallet, transactionHash, signature);
    } catch (err) {
      log.warn({ err, requestId: c.get("requestId") }, "self-paid transaction not signed: the chain could not be read");
      return c.json(NETWORK_UNAVAILABLE, 503);
    }
    if (!proof.ok) {
      log.warn({ requestId: c.get("requestId"), reason: proof.reason }, "self-paid transaction not signed");
      if (proof.reason === "invalid") return c.json(WRONG_SIGNATURE, 400);
      return c.json({ error: "The account is not deployed yet", code: "account_not_deployed" }, 422);
    }
    if (!(await intentDeps.claim(composed.ids))) return c.json(ALREADY_SENT, 409);
    await intentDeps.record(composed.ids, transactionHash);
    return c.json({ signature, transactionHash });
  });

  app.post("/deploy/build", async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { ownerPubkey?: string; ownerAddress?: string; salt?: string }
      | null;
    if (!body?.ownerPubkey || !body.ownerAddress) {
      return c.json({ error: "ownerPubkey and ownerAddress are required", code: "invalid_request" }, 400);
    }

    const outcome = await buildDeployment({ clientFactory }, {
      ownerPubkey: body.ownerPubkey,
      ownerAddress: body.ownerAddress,
      salt: body.salt,
    });
    return c.json(outcome.body, outcome.status);
  });

  app.post("/deploy/execute", async (c) => {
    const accountId = c.get("sessionAccountId");
    if (!accountId) return c.json(SIGN_IN_TO_DEPLOY, 401);
    const body = (await c.req.json().catch(() => null)) as
      | { ownerAddress?: string; typedData?: unknown; signature?: string[]; deployment?: unknown; replace?: unknown; proof?: unknown }
      | null;
    if (!body?.ownerAddress || !body.typedData || !body.signature || !body.deployment) {
      return c.json({ error: "ownerAddress, typedData, signature and deployment are required", code: "invalid_request" }, 400);
    }
    const classHash = getCoordinates("STARKNET").mediaWalletClassHash;
    const ownerKey =
      classHash &&
      deploymentIsMediaWallet(body.deployment, body.ownerAddress, classHash) &&
      typedDataMatchesCalls(body.typedData, deploymentCalls(body.ownerAddress))
        ? singleOwnerKey(body.deployment)
        : null;
    if (!ownerKey) {
      return c.json({ error: "Only a Media Wallet deployment can be sponsored", code: "invalid_request" }, 400);
    }
    const address = normalizeAddress("STARKNET", body.ownerAddress);
    const proof = parseProof(body.proof);
    if (!proof) return c.json(WALLET_NOT_PROVEN, 409);
    const proved = await prove({ chain: "STARKNET", wallet: address, ...proof, newWalletOwnerKey: ownerKey });
    if (!proved.ok) {
      log.warn({ requestId: c.get("requestId"), reason: proved.body.error }, "wallet deploy refused: the wallet was not proven");
      return c.json(proved.status === 503 ? NETWORK_UNAVAILABLE : WALLET_NOT_PROVEN, 409);
    }
    try {
      await attachWallet({ accountId, appId: callerApp(c), wallet: proved.wallet, replace: body.replace === true });
    } catch (err) {
      if (err instanceof WalletOwnedElsewhereError) return c.json(WALLET_NOT_LINKED, 409);
      if (err instanceof WalletAlreadyAttachedError) return c.json(ALREADY_SET_UP, 409);
      if (err instanceof WalletReplacementLimitError) return c.json(REPLACEMENT_LIMIT, 429);
      log.error({ err, accountId, address }, "wallet could not be linked to its account before deploy");
      return c.json(WALLET_NOT_LINKED, 500);
    }
    try {
      const result = await clientFactory().executeTransaction(
        {
          type: "deploy_and_invoke",
          deployment: body.deployment,
          invoke: {
            userAddress: body.ownerAddress,
            typedData: body.typedData,
            signature: body.signature,
          },
        },
        SPONSORED,
      );
      return c.json({ transactionHash: txHashOf(result) });
    } catch (err) {
      const failure = classifyPaymasterError(err, "execute");
      log.warn({ err, status: failure.status }, "sponsored deploy execute failed");
      if (failure.code === "may_have_broadcast") bill(c, 0, 1);
      return c.json({ error: failure.message, code: failure.code }, failure.status);
    }
  });

  return app;
}
