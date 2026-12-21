import { normalizeAddress } from "../../../utils/starknet.js";
import { encodeByteArray } from "../../../orchestrator/intent/shared.js";
import type { StoredRun } from "../../../launchpad/run-store.js";
import { parseRunSpec } from "../../../launchpad/services/index.js";
import type { CertificateEmissionSpec } from "../../../launchpad/services/certificate-emission/definition.js";
import { COLLECTION_CREATED_SELECTOR } from "../../../config/constants.js";
import {
  readProgress,
  certificateMetadata,
  type CertificateEmissionProgress,
} from "../../../launchpad/services/certificate-emission/progress.js";
import { pinnedValue } from "../../../launchpad/services/step-state.js";
import type { ReceiptEvent, RunContext } from "./context.js";
import { NotReady, type ActiveBase, type RunServiceSteps } from "./steps.js";
import { batchStep, collectionStep, guestFiles, guestRunKit, registerGuestRoutes } from "./guest-steps.js";
import { sameFelt } from "@medialane/sdk/starknet";

const SERVICE = "certificate-emission";

export function createdPopCollection(events: ReceiptEvent[], factory: string): string | null {
  for (const event of events) {
    if (!sameFelt(event.from_address, factory) || !sameFelt(event.keys?.[0], COLLECTION_CREATED_SELECTOR)) continue;
    const address = event.data?.[0];
    if (address && BigInt(address) !== 0n) return normalizeAddress("STARKNET", address);
  }
  return null;
}

interface ActiveRun extends ActiveBase {
  spec: CertificateEmissionSpec;
  progress: CertificateEmissionProgress;
}

export function certificateEmissionSteps(ctx: RunContext): RunServiceSteps<ActiveRun> {
  const chain = () => ctx.certificateEmission();
  const kit = guestRunKit<ActiveRun>(ctx, SERVICE, "routes:launchpad-runs:certificate-emission");

  const issuesWithCollectionUri = (active: ActiveRun) =>
    active.spec.collection.kind === "new" && !!active.progress.collection?.address && !active.progress.collection?.baseUri;

  return {
    service: SERVICE,
    load(run: StoredRun) {
      const parsed = parseRunSpec(run.service, run.spec);
      if (parsed.service !== SERVICE) throw new Error("This run does not issue certificates");
      return { run, apiCreditsId: run.apiCreditsId, spec: parsed.spec, progress: readProgress(run.progress) };
    },
    sponsored: [
      collectionStep(kit, {
        calls: ({ choice, baseUri }) => [
          {
            contractAddress: chain().popFactory(),
            entrypoint: "create_collection",
            calldata: [...encodeByteArray(choice.name), ...encodeByteArray(choice.symbol), ...encodeByteArray(baseUri), "0"],
          },
        ],
        factory: () => chain().popFactory(),
        createdAddress: createdPopCollection,
      }),
      batchStep(kit, async (active, { owner, collection, recipients }) => {
        const tokenUri = pinnedValue(active.progress.tokenUri);
        if (!tokenUri) throw new NotReady("The certificate's metadata is not stored yet");
        if (active.spec.collection.kind === "existing") {
          const organizer = await chain().organizerOf(collection);
          if (normalizeAddress("STARKNET", organizer) !== normalizeAddress("STARKNET", owner)) {
            throw new NotReady("This collection is organized by another wallet");
          }
        }
        return recipients.map((recipient) => ({
          contractAddress: collection,
          entrypoint: "issue",
          calldata: [recipient, ...encodeByteArray(issuesWithCollectionUri(active) ? "" : tokenUri)],
        }));
      }),
    ],
    files: guestFiles(kit),
    extra(app, tools) {
      registerGuestRoutes(kit, app, tools, {
        metadataPath: "/certificate-metadata",
        walletsPath: "/recipients",
        noun: "certificate",
        metadata: (active, creator) => certificateMetadata(active.spec, active.progress, creator),
        wallets: chain,
      });
    },
  };
}
