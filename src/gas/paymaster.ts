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

const EXECUTION_ERROR = 156;
const SUBMISSION_UNCERTAIN = 171;
const CONTRACT_REFUSAL = /\b(Nested|Message)\(|Transaction execution has failed/;
const WRAPPER_REASONS = /multicall-failed|ENTRYPOINT_FAILED|unwrap failed/i;

const UNAVAILABLE = "AVNU, the service that pays network fees for Medialane, is not working right now. Nothing was sent and nothing was charged. Actions are free again as soon as it is back.";
const NOT_CONFIGURED = "Fee payment is not configured on Medialane, so the network fee could not be covered. Nothing was sent and nothing was charged.";
const MAY_HAVE_BROADCAST = "This may already have gone through. Check Activity before repeating it, so it does not happen twice.";
const NOT_DEPLOYED = "The account is not deployed yet: Media Wallet is still being set up. Nothing was sent and nothing was charged.";
const BALANCE_TOO_LOW = "The wallet balance is lower than the amount this needs. Nothing was sent and nothing was charged.";

function paymasterAnswer(err: unknown): { code: number; reason: string } | null {
  const answer = (err as { baseError?: { code?: unknown; data?: unknown } } | null | undefined)?.baseError;
  if (typeof answer?.code !== "number" || answer.code <= 0) return null;
  const reason = (answer.data as { execution_error?: unknown } | null | undefined)?.execution_error ?? "";
  return { code: answer.code, reason: typeof reason === "string" ? reason : `Nested(${JSON.stringify(reason)})` };
}

function refusalMessage(reason: string): string {
  const reasons = [...reason.matchAll(/\('([^']+)'\)/g)].map((match) => match[1]!).filter((text) => !WRAPPER_REASONS.test(text));
  const last = reasons.at(-1);
  return `The contract refused this action${last ? ` with the reason "${last}"` : ""}. Nothing was sent and nothing was charged.`;
}

export function classifyPaymasterError(err: unknown, stage: "build" | "execute" = "build"): PaymasterErrorResult {
  const text = err instanceof Error ? err.message : typeof err === "object" && err !== null ? JSON.stringify(err) : String(err ?? "");
  const detail = redactUrls(text).slice(-1500);

  if (text.includes("AVNU_PAYMASTER_API_KEY")) {
    return { status: 503, message: NOT_CONFIGURED, code: "sponsor_unavailable", detail };
  }

  const answer = paymasterAnswer(err);
  if (stage === "execute" && (!answer || answer.code === SUBMISSION_UNCERTAIN)) {
    return { status: 502, message: MAY_HAVE_BROADCAST, code: "may_have_broadcast", detail };
  }

  if (answer?.code === EXECUTION_ERROR && CONTRACT_REFUSAL.test(answer.reason)) {
    if (answer.reason.includes("ENTRYPOINT_NOT_FOUND")) return { status: 422, message: NOT_DEPLOYED, code: "account_not_deployed", detail };
    if (/insufficient balance|u256_sub overflow/i.test(answer.reason)) {
      return { status: 422, message: BALANCE_TOO_LOW, code: "insufficient_balance", detail };
    }
    return { status: 422, message: refusalMessage(answer.reason), code: "not_executable", detail };
  }

  return { status: 503, message: UNAVAILABLE, code: "sponsor_unavailable", detail };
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

