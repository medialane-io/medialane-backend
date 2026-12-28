import { z } from "zod";
import type { Context } from "hono";
import type { AppEnv } from "../../../types/hono.js";
import prisma from "../../../db/client.js";
import { callRpc } from "../../../utils/starknet.js";
import { creditsForAction } from "../../../payments/pricing.js";
import { createSignedUpload, findPinnedFile, uploadJson } from "../../../orchestrator/metadataPin.js";
import type { RunStore, StoredRun } from "../../../launchpad/run-store.js";
import { forbidden, notFound } from "../../http/errors.js";
import type { PriceOf } from "../../../launchpad/steps.js";
import {
  dataTokenizationRegistry,
  productionMintCallDeps,
  type MintCallDeps,
} from "../../../launchpad/services/data-tokenization/mint-calls.js";
import { productionTicketingDeps, type TicketingDeps } from "../../../launchpad/services/ip-ticketing/chain.js";
import {
  productionCertificateEmissionDeps,
  type CertificateEmissionDeps,
} from "../../../launchpad/services/certificate-emission/chain.js";
import {
  productionDataTokenizationGuestDeps,
  type DataTokenizationGuestDeps,
} from "../../../launchpad/services/data-tokenization/guests.js";
import { defaultClient, type SponsoredInvokeDeps } from "../../../gas/paymaster.js";

export type ReceiptStatus = "SUCCEEDED" | "REVERTED" | "PENDING";

export interface ReceiptEvent {
  from_address?: string;
  keys?: string[];
  data?: string[];
}

export interface RunReceipt {
  status: ReceiptStatus;
  events: ReceiptEvent[];
}

export interface ExecutionDeps {
  signedUpload(input: { name: string; size: number; type: string; keyvalues: Record<string, string> }): Promise<string>;
  pinnedFile(cid: string): Promise<{ size: number } | null>;
  pinJson(data: object): Promise<string>;
  mintCalls: MintCallDeps;
  sponsored: SponsoredInvokeDeps;
  receipt(txHash: string): Promise<RunReceipt>;
  registry(): string;
}

export type IntentPayment = (intentId: string, apiCreditsId: string) => Promise<string | null>;

export interface RunRouteDeps {
  store: RunStore;
  priceOf?: PriceOf;
  intentPayment?: IntentPayment;
  execution?: ExecutionDeps;
  ticketing?: TicketingDeps;
  certificateEmission?: CertificateEmissionDeps;
  dataTokenizationGuests?: DataTokenizationGuestDeps;
}

export interface RunContext {
  store: RunStore;
  priceOf: PriceOf;
  intentPayment: IntentPayment;
  execution(): ExecutionDeps;
  ticketing(): TicketingDeps;
  certificateEmission(): CertificateEmissionDeps;
  dataTokenizationGuests(): DataTokenizationGuestDeps;
}

async function productionReceipt(txHash: string): Promise<RunReceipt> {
  try {
    const receipt = (await callRpc((provider) => provider.getTransactionReceipt(txHash))) as {
      execution_status?: string;
      events?: ReceiptEvent[];
    };
    const status: ReceiptStatus =
      receipt.execution_status === "SUCCEEDED" ? "SUCCEEDED" : receipt.execution_status === "REVERTED" ? "REVERTED" : "PENDING";
    return { status, events: receipt.events ?? [] };
  } catch {
    return { status: "PENDING", events: [] };
  }
}

function productionExecution(): ExecutionDeps {
  return {
    signedUpload: createSignedUpload,
    pinnedFile: findPinnedFile,
    pinJson: uploadJson,
    mintCalls: productionMintCallDeps,
    sponsored: { clientFactory: defaultClient },
    receipt: productionReceipt,
    registry: dataTokenizationRegistry,
  };
}

export function createRunContext(deps: RunRouteDeps): RunContext {
  let execution = deps.execution;
  return {
    store: deps.store,
    priceOf: deps.priceOf ?? ((action) => creditsForAction(action)),
    intentPayment:
      deps.intentPayment ??
      (async (intentId, apiCreditsId) => {
        const payment = await prisma.payment.findFirst({
          where: { fundingIntentId: intentId, apiCreditsId, status: "SETTLED" },
          select: { id: true },
        });
        return payment?.id ?? null;
      }),
    execution: () => (execution ??= productionExecution()),
    ticketing: () => deps.ticketing ?? productionTicketingDeps,
    certificateEmission: () => deps.certificateEmission ?? productionCertificateEmissionDeps,
    dataTokenizationGuests: () => deps.dataTokenizationGuests ?? productionDataTokenizationGuestDeps,
  };
}

export const walletBody = z.object({ userAddress: z.string().min(3) }).loose();

export const executeBody = z.object({
  userAddress: z.string().min(3),
  typedData: z.unknown().optional(),
  signature: z.array(z.string()).min(1),
});

export function specError(err: unknown) {
  if (err instanceof z.ZodError) {
    return { error: "The run is not complete", issues: err.issues.map((i) => ({ path: i.path, message: i.message })) };
  }
  return { error: "The run is not complete" };
}

export async function assertOwnsWallet(ctx: RunContext, c: Context<AppEnv>, address: string | undefined): Promise<string> {
  if (!address || !(await ctx.store.ownsWallet(c.get("account").id, address))) {
    throw forbidden("Use a wallet on your own account");
  }
  return address;
}

export async function ownRun(ctx: RunContext, id: string, apiCreditsId: string): Promise<StoredRun> {
  const run = await ctx.store.get(id, apiCreditsId);
  if (!run) throw notFound("Run");
  return run;
}

export function indexParam(c: Context<AppEnv>): number | null {
  const index = Number(c.req.param("index"));
  return Number.isInteger(index) && index >= 0 ? index : null;
}
