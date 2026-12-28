import type { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../../../types/hono.js";
import { buildCollectionMetadata } from "@medialane/sdk";
import { publicReport } from "../../../launchpad/present.js";
import { createLogger } from "../../../utils/logger.js";
import { normalizeAddress } from "../../../utils/starknet.js";
import { stepCredits, type RunService } from "../../../launchpad/services/index.js";
import type { NewCollection } from "../../../launchpad/services/collection-metadata.js";
import type { Call } from "../../../launchpad/services/ip-ticketing/chain.js";
import { canSubmit, pinnedValue } from "../../../launchpad/services/step-state.js";
import {
  allBatchesSucceeded,
  batchGuests,
  collectionAddressOf,
  guestCollectionImage,
  guestCollectionImageUri,
  type GuestRunProgress,
  type GuestRunSpec,
} from "../../../launchpad/services/guest-run.js";
import type { RecipientWallet } from "../../../utils/recipientWallets.js";
import type { RegisterInput, RegisterResult } from "../../../provisioning/register.js";
import { assertOwnsWallet, walletBody, type ReceiptEvent, type RunContext } from "./context.js";
import { NotReady, type ActiveBase, type RunFiles, type SponsoredStep, type StepTools } from "./steps.js";
import { validated } from "../../http/validate.js";

// Steps and routes shared by runs that issue one token to each guest on a list
// (certificate emission and IP ticketing). Each service supplies only what differs.

export interface GuestActive extends ActiveBase {
  spec: GuestRunSpec;
  progress: GuestRunProgress;
}

export interface GuestWallets {
  resolveWallets(guests: string[]): Promise<RecipientWallet[]>;
  registerWallet(input: RegisterInput): Promise<RegisterResult>;
}

export interface GuestRunKit<A extends GuestActive> {
  service: RunService;
  ctx: RunContext;
  log: ReturnType<typeof createLogger>;
  record(active: A, path: string[], value: unknown): Promise<void>;
  collectionOf(active: A): string;
}

export function guestRunKit<A extends GuestActive>(ctx: RunContext, service: RunService, logName: string): GuestRunKit<A> {
  return {
    service,
    ctx,
    log: createLogger(logName),
    record: (active, path, value) => ctx.store.record(active.run.id, active.apiCreditsId, path, value),
    collectionOf(active) {
      const address = collectionAddressOf(active.spec, active.progress);
      if (!address) throw new NotReady("Create the collection first");
      return normalizeAddress("STARKNET", address);
    },
  };
}

export function collectionStep<A extends GuestActive>(
  kit: GuestRunKit<A>,
  opts: {
    calls(input: { choice: NewCollection; owner: string; baseUri: string }): Promise<Call[]> | Call[];
    factory(): string;
    createdAddress(events: ReceiptEvent[], factory: string): string | null;
  },
): SponsoredStep<A> {
  const { ctx, log, record } = kit;
  return {
    route: "collection",
    label: "The collection",
    path: () => ["collection", "tx"],
    credits: () => stepCredits(kit.service, "collection", 0, ctx.priceOf),
    open: (active) => !active.progress.collection?.address && canSubmit(active.progress.collection?.tx),
    async calls(active, _index, owner) {
      const choice = active.spec.collection;
      if (choice.kind !== "new") throw new NotReady("This run uses an existing collection");
      let baseUri = active.progress.collection?.baseUri;
      if (!baseUri) {
        const imageUri = guestCollectionImageUri(active.spec, active.progress);
        if (choice.image && !imageUri) throw new NotReady("The collection image is not uploaded yet");
        baseUri = await ctx.execution().pinJson(
          buildCollectionMetadata({
            name: choice.name,
            description: choice.description,
            image: imageUri,
            externalLink: choice.externalLink,
            owner: normalizeAddress("STARKNET", owner),
          }),
        );
        active.progress.collection = { ...active.progress.collection, baseUri };
        await record(active, ["collection"], active.progress.collection);
      }
      return opts.calls({ choice, owner, baseUri });
    },
    state: (active) => active.progress.collection?.tx,
    async succeeded(active, _index, receipt, txHash, c) {
      const collectionAddress = opts.createdAddress(receipt.events, opts.factory());
      if (!collectionAddress) {
        log.error({ run: active.run.id, txHash }, "collection created but its address was not in the receipt");
        return c.json({ error: "The collection was created but its address could not be read yet. Try again shortly." }, 502);
      }
      await record(active, ["collection", "tx"], { txHash, status: "SUCCEEDED" });
      await record(active, ["collection", "address"], collectionAddress);
      return c.json({ data: { status: "SUCCEEDED", collectionAddress } });
    },
  };
}

export function batchStep<A extends GuestActive>(
  kit: GuestRunKit<A>,
  calls: (active: A, input: { owner: string; collection: string; recipients: string[] }) => Promise<Call[]>,
): SponsoredStep<A> {
  const { ctx, record } = kit;
  return {
    route: "batches/:index",
    label: "This batch",
    path: (index) => ["batches", String(index)],
    credits: (active, index) => stepCredits(kit.service, "emission", batchGuests(active.spec, index).length, ctx.priceOf),
    open: (active, index) => canSubmit(active.progress.batches[String(index)]),
    async calls(active, index, owner) {
      const guests = batchGuests(active.spec, index);
      if (guests.length === 0) throw new NotReady("There is no such batch in this run");
      const collection = kit.collectionOf(active);
      const recipients = guests.map((guest) => pinnedValue(active.progress.wallets[guest]));
      if (recipients.some((recipient) => !recipient)) throw new NotReady("This batch is waiting for its guests' wallets");
      return calls(active, { owner, collection, recipients: recipients as string[] });
    },
    state: (active, index) => active.progress.batches[String(index)],
    async succeeded(active, index, _receipt, txHash, c) {
      await record(active, ["batches", String(index)], { txHash, status: "SUCCEEDED" });
      const batches = { ...active.progress.batches, [String(index)]: { txHash, status: "SUCCEEDED" as const } };
      if (!allBatchesSucceeded(active.spec, batches)) {
        return c.json({ data: { index, status: "SUCCEEDED", completed: false } });
      }
      const report = await ctx.store.complete({ id: active.run.id, apiCreditsId: active.apiCreditsId, status: "COMPLETED" });
      return c.json({ data: { index, status: "SUCCEEDED", completed: true, refunded: report?.refunded ?? 0, report: report && publicReport(report) } });
    },
  };
}

export function guestFiles<A extends GuestActive>(kit: GuestRunKit<A>): RunFiles<A> {
  return {
    expected: (active, name) => {
      if (active.spec.artwork?.name === name) return active.spec.artwork;
      const image = guestCollectionImage(active.spec);
      return image?.name === name ? image : null;
    },
    uri: (active, name) =>
      active.spec.artwork?.name === name ? pinnedValue(active.progress.artwork) : pinnedValue(active.progress.collectionImage),
    path: (active, name) => (active.spec.artwork?.name === name ? ["artwork"] : ["collectionImage"]),
    credits: () => stepCredits(kit.service, "file", 1, kit.ctx.priceOf),
  };
}

const walletRequest = z.object({ recipient: z.email() });

export interface GuestRoutes<A extends GuestActive> {
  // Paths are part of each service's public API and differ between services.
  metadataPath: string;
  walletsPath: string;
  // The thing being issued, as it reads in "The <noun>'s metadata".
  noun: string;
  metadata(active: A, creator: string): object;
  wallets(): GuestWallets;
}

export function registerGuestRoutes<A extends GuestActive>(
  kit: GuestRunKit<A>,
  app: Hono<AppEnv>,
  { loadActive, notReady }: StepTools<A>,
  routes: GuestRoutes<A>,
): void {
  const { ctx, log, record } = kit;

  app.post(routes.metadataPath, validated("json", walletBody, { message: "userAddress is required" }), async (c) => {
    const active = await loadActive(c);
    if (active instanceof Response) return active;

    const body = c.req.valid("json");
    await assertOwnsWallet(ctx, c, body.userAddress);

    let metadata: Record<string, unknown>;
    try {
      metadata = { ...routes.metadata(active, normalizeAddress("STARKNET", body.userAddress)) };
    } catch (err) {
      return notReady(c, err);
    }

    const credits = await stepCredits(kit.service, "metadata", 1, ctx.priceOf);
    const path = ["tokenUri"];
    if (!(await ctx.store.reserve({ id: active.run.id, apiCreditsId: active.apiCreditsId, credits, path }))) {
      return c.json({ error: `The ${routes.noun}'s metadata is already stored` }, 409);
    }
    try {
      const tokenUri = await ctx.execution().pinJson(metadata);
      await record(active, path, tokenUri);
      return c.json({ data: { tokenUri } }, 201);
    } catch (err) {
      await ctx.store.release({ id: active.run.id, apiCreditsId: active.apiCreditsId, credits, path });
      log.warn({ err, run: active.run.id }, "run metadata pin failed");
      return c.json({ error: `Could not store the ${routes.noun}'s metadata. Try again.` }, 502);
    }
  });

  app.post(`${routes.walletsPath}/resolve`, async (c) => {
    const active = await loadActive(c);
    if (active instanceof Response) return active;

    const waiting = active.spec.guests.filter((guest) => active.progress.wallets[guest] === undefined);
    const resolved = waiting.length > 0 ? await routes.wallets().resolveWallets(waiting) : [];
    const pending: string[] = [];
    for (const { email, walletAddress } of resolved) {
      if (walletAddress) await record(active, ["wallets", email], walletAddress);
      else pending.push(email);
    }
    return c.json({ data: { pending } });
  });

  app.post(routes.walletsPath, validated("json", walletRequest, { message: "recipient is required" }), async (c) => {
    const active = await loadActive(c);
    if (active instanceof Response) return active;

    const body = c.req.valid("json");
    const recipient = body.recipient.trim().toLowerCase();
    if (!active.spec.guests.includes(recipient)) return c.json({ error: `${recipient} is not on this run's guest list` }, 400);

    const credits = await stepCredits(kit.service, "wallet", 1, ctx.priceOf);
    const path = ["wallets", recipient];
    if (!(await ctx.store.reserve({ id: active.run.id, apiCreditsId: active.apiCreditsId, credits, path }))) {
      return c.json({ error: `${recipient} already has a wallet on the way` }, 409);
    }

    let result;
    try {
      result = await routes.wallets().registerWallet({ chain: "STARKNET", email: recipient });
    } catch (err) {
      log.warn({ err, run: active.run.id }, "run wallet provisioning failed");
      result = null;
    }
    if (!result || result.status === 502) {
      await ctx.store.release({ id: active.run.id, apiCreditsId: active.apiCreditsId, credits, path });
      return c.json({ error: `Could not prepare a wallet for ${recipient}. Try again.` }, 502);
    }

    await record(active, path, result.walletAddress);
    return c.json({ data: { recipient, ready: true } }, 201);
  });
}
