import { PaymasterRpc, type Call } from "starknet";
import type { SponsorshipFailureCode } from "@medialane/sdk/starknet";
import { createLogger } from "../utils/logger.js";

const log = createLogger("gas:paymaster");

const AVNU_PAYMASTER_URL = "https://starknet.paymaster.avnu.fi";
export const SPONSORED = { version: "0x1", feeMode: { mode: "sponsored" } } as const;
export interface PaymasterClient {
  buildTransaction(req: unknown, opts: unknown): Promise<unknown>;
  executeTransaction(req: unknown, opts: unknown): Promise<unknown>;
}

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

/** The paymaster reports losing its own node as if the transaction had failed. */
const PAYMASTER_LOST_ITS_NODE = /error sending request for url/i;

/** `network_unavailable` and not `sponsor_unavailable`: the latter makes apps ask the user to pay the gas. */
function outage(stage: "build" | "execute", detail: string): PaymasterErrorResult {
  if (stage === "execute") {
    return { status: 502, message: "The sponsored transaction may have been submitted. Check your activity before trying again.", code: "may_have_broadcast", detail };
  }
  return { status: 503, message: "This is a problem on our side. Nothing was sent. Please try again in a few minutes.", code: "network_unavailable", detail };
}

export function classifyPaymasterError(err: unknown, stage: "build" | "execute" = "build"): PaymasterErrorResult {
  const text =
    err instanceof Error
      ? `${err.message}`
      : typeof err === "object" && err !== null
        ? JSON.stringify(err)
        : String(err ?? "");
  // The library puts the whole request first and the reason last.
  const detail = redactUrls(text).slice(-1500);

  if (text.includes("AVNU_PAYMASTER_API_KEY")) {
    return { status: 503, message: "Gas sponsorship is not configured", code: "sponsor_unavailable", detail };
  }

  if (PAYMASTER_LOST_ITS_NODE.test(text)) return outage(stage, detail);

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

  return outage(stage, detail);
}

const BUILD_RETRY_DELAYS_MS = [500, 1500];
const BUILD_RETRY_WINDOW_MS = 8000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Building sends nothing, so it is safe to try again while the paymaster is failing. */
export async function buildWithRetry(client: PaymasterClient, request: unknown, sleep: (ms: number) => Promise<void> = wait): Promise<unknown> {
  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.buildTransaction(request, SPONSORED);
    } catch (err) {
      const delay = BUILD_RETRY_DELAYS_MS[attempt];
      const temporary = classifyPaymasterError(err).code === "network_unavailable";
      if (!temporary || delay === undefined || Date.now() - started > BUILD_RETRY_WINDOW_MS) throw err;
      log.warn({ err, attempt: attempt + 1 }, "paymaster unavailable, building again");
      await sleep(delay);
    }
  }
}

export function txHashOf(result: unknown): string {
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
  const prepared = (await buildWithRetry(client,
    { type: "invoke", invoke: { userAddress: input.userAddress, calls: input.calls } },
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
    const prepared = (await buildWithRetry(deps.clientFactory(),
      { type: "invoke", invoke: { userAddress: body.userAddress, calls: body.calls } },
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

