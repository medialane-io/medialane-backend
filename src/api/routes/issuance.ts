import { Hono } from "hono";
import { validated } from "../http/validate.js";
import type { AppEnv } from "../../types/hono.js";
import { IDENTITY_SCHEME, normalizeIdentityValue } from "../../utils/identity.js";
import { getService } from "@medialane/sdk";
import { buildMintIntent } from "../../orchestrator/intent/index.js";
import { normalizeAddress } from "../../utils/starknet.js";
import { resolveRecipientWallets, type RecipientWallet } from "../../utils/recipientWallets.js";
import type { Chain } from "@prisma/client";
import { DEFAULT_BATCH_SIZE, MAX_RECIPIENTS, emissionSchema } from "@medialane/sdk/contract";

export { DEFAULT_BATCH_SIZE, MAX_RECIPIENTS };


export type Call = { contractAddress: string; entrypoint: string; calldata: string[] };

export interface IssuanceDeps {
  resolveWallets: (chain: Chain, emails: string[]) => Promise<RecipientWallet[]>;
  buildMintCalls: (input: {
    service: string;
    owner: string;
    recipient: string;
    collectionId?: string;
    collectionContract?: string;
    tokenUri?: string;
    tokenId?: string;
    amount?: string;
  }) => Promise<Call[]>;
}

export function dedupeRecipients(emails: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of emails) {
    const value = normalizeIdentityValue(IDENTITY_SCHEME.EMAIL, raw);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

export function chunk<T>(items: T[], size: number): T[][] {
  if (size < 1) throw new Error("batch size must be at least 1");
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function serviceCanMint(serviceId: string): boolean {
  return getService(serviceId)?.capabilities.includes("mint") ?? false;
}

export function registryForService(serviceId: string): string | undefined {
  return getService(serviceId)?.onchain?.STARKNET?.factoryAddress;
}

export function createIssuanceRoutes(deps: IssuanceDeps): Hono<AppEnv> {
  const app = new Hono<AppEnv>();

  app.post("/emission", validated("json", emissionSchema), async (c) => {
    const body = c.req.valid("json");

    if (!serviceCanMint(body.service)) {
      return c.json({ error: "service_cannot_mint", service: body.service }, 400);
    }

    const recipients = dedupeRecipients(body.recipients);
    if (recipients.length === 0) return c.json({ error: "no_recipients" }, 400);

    const resolved = await deps.resolveWallets(body.chain, recipients);

    const unprovisioned = resolved.filter((r) => !r.walletAddress).map((r) => r.email);
    if (unprovisioned.length > 0) {
      return c.json({ error: "recipients_not_provisioned", recipients: unprovisioned }, 409);
    }

    const owner = normalizeAddress(body.chain, body.owner);
    const calls: Call[] = [];
    for (const r of resolved) {
      const built = await deps.buildMintCalls({
        service: body.service,
        owner,
        recipient: r.walletAddress!,
        collectionId: body.collectionId,
        collectionContract: body.collectionContract ?? registryForService(body.service),
        tokenUri: body.tokenUri,
        tokenId: body.tokenId,
        amount: body.amount,
      });
      calls.push(...built);
    }

    const batches = chunk(calls, body.batchSize);

    return c.json({
      data: {
        service: body.service,
        recipientCount: resolved.length,
        callCount: calls.length,
        batches,
      },
    });
  });

  return app;
}

const productionDeps: IssuanceDeps = {
  resolveWallets: resolveRecipientWallets,
  buildMintCalls: async (input) => {
    const { calls } = await buildMintIntent({
      service: input.service,
      owner: input.owner,
      recipient: input.recipient,
      collectionId: input.collectionId,
      collectionContract: input.collectionContract,
      tokenUri: input.tokenUri,
      tokenId: input.tokenId,
      amount: input.amount,
    } as never);
    return calls as Call[];
  },
};

export const issuanceRoutes = createIssuanceRoutes(productionDeps);
