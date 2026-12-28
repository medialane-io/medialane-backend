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

