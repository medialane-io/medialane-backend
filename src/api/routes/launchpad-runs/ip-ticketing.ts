import { normalizeAddress } from "../../../utils/starknet.js";
import { COLLECTION_DEPLOYED_SELECTOR } from "../../../config/constants.js";
import type { StoredRun } from "../../../launchpad/run-store.js";
import { parseRunSpec, stepCredits } from "../../../launchpad/services/index.js";
import type { IpTicketingSpec } from "../../../launchpad/services/ip-ticketing/definition.js";
import { TICKET_CREATED_SELECTOR, type Call } from "../../../launchpad/services/ip-ticketing/chain.js";
import { readProgress, ticketMetadata, type IpTicketingProgress } from "../../../launchpad/services/ip-ticketing/progress.js";
import { canSubmit, pinnedValue } from "../../../launchpad/services/step-state.js";
import { u256ToBigInt } from "@medialane/sdk";
import type { ReceiptEvent, RunContext } from "./context.js";
import { NotReady, type ActiveBase, type RunServiceSteps } from "./steps.js";
import { batchStep, collectionStep, guestFiles, guestRunKit, registerGuestRoutes } from "./guest-steps.js";
import { sameFelt } from "@medialane/sdk/starknet";

const SERVICE = "ip-ticketing";

interface ActiveRun extends ActiveBase {
  spec: IpTicketingSpec;
  progress: IpTicketingProgress;
}

export function createdCollectionAddress(events: ReceiptEvent[], factory: string): string | null {
  for (const event of events) {
    if (!sameFelt(event.from_address, factory) || !sameFelt(event.keys?.[0], COLLECTION_DEPLOYED_SELECTOR)) continue;
    const address = event.keys?.[1];
    if (address && BigInt(address) !== 0n) return normalizeAddress("STARKNET", address);
  }
  return null;
}

export function createdTicketId(events: ReceiptEvent[], collection: string): string | null {
  for (const event of events) {
    if (!sameFelt(event.from_address, collection) || !sameFelt(event.keys?.[0], TICKET_CREATED_SELECTOR)) continue;
    const low = event.keys?.[1];
    if (!low) continue;
    return u256ToBigInt(low, event.keys?.[2] ?? "0x0").toString();
  }
  return null;
}

export function ipTicketingSteps(ctx: RunContext): RunServiceSteps<ActiveRun> {
  const chain = () => ctx.ticketing();
  const kit = guestRunKit<ActiveRun>(ctx, SERVICE, "routes:launchpad-runs:ip-ticketing");
  const { log, record } = kit;

  const ticketIdOf = (active: ActiveRun) => {
    const ticketId = active.progress.tier?.ticketId;
    if (!ticketId) throw new NotReady("Create the ticket type first");
    return ticketId;
  };

  return {
    service: SERVICE,
    load(run: StoredRun) {
      const parsed = parseRunSpec(run.service, run.spec);
      if (parsed.service !== SERVICE) throw new Error("This run does not issue tickets");
      return { run, apiCreditsId: run.apiCreditsId, spec: parsed.spec, progress: readProgress(run.progress) };
    },
    sponsored: [
      collectionStep(kit, {
        calls: ({ choice, owner, baseUri }) => chain().collectionCalls({ owner, name: choice.name, symbol: choice.symbol, baseUri }),
        factory: () => chain().factory(),
        createdAddress: createdCollectionAddress,
      }),
      {
        route: "tier",
        label: "The ticket type",
        path: () => ["tier", "tx"],
        credits: () => stepCredits(SERVICE, "tier", 0, ctx.priceOf),
        open: (active) => !active.progress.tier?.ticketId && canSubmit(active.progress.tier?.tx),
        async calls(active, _index, owner) {
          const collection = kit.collectionOf(active);
          const metadataUri = pinnedValue(active.progress.tokenUri);
          if (!metadataUri) throw new NotReady("Store the ticket's metadata first");
          const { spec } = active;
          return chain().tierCalls({
            owner,
            collection,
            maxSupply: String(spec.supply ?? spec.guests.length),
            royaltyBps: Math.round(spec.terms.royalty * 100),
            metadataUri,
            startTime: spec.validFrom,
            endTime: spec.validUntil,
          });
        },
        state: (active) => active.progress.tier?.tx,
        async succeeded(active, _index, receipt, txHash, c) {
          const ticketId = createdTicketId(receipt.events, kit.collectionOf(active));
          if (!ticketId) {
            log.error({ run: active.run.id, txHash }, "ticket type created but its id was not in the receipt");
            return c.json({ error: "The ticket type was created but its id could not be read yet. Try again shortly." }, 502);
          }
          await record(active, ["tier", "tx"], { txHash, status: "SUCCEEDED" });
          await record(active, ["tier", "ticketId"], ticketId);
          return c.json({ data: { status: "SUCCEEDED", ticketId } });
        },
      },
      batchStep(kit, async (active, { owner, collection, recipients }) => {
        const ticketId = ticketIdOf(active);
        const calls: Call[] = [];
        for (const recipient of recipients) {
          calls.push(...(await chain().mintCalls({ owner, recipient, collection, ticketId })));
        }
        return calls;
      }),
    ],
    files: guestFiles(kit),
    extra(app, tools) {
      registerGuestRoutes(kit, app, tools, {
        metadataPath: "/metadata",
        walletsPath: "/wallets",
        noun: "ticket",
        metadata: (active, creator) => ticketMetadata(active.spec, active.progress, creator),
        wallets: chain,
      });
    },
  };
}
